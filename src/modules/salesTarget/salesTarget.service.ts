import crypto from "crypto";
import { QueryTypes, Transaction } from "sequelize";
import { sequelize } from "../../config/dbConnection";
import { userHasPermission } from "../../config/checkPermission";
import { ServiceError } from "../shared/serviceError";
// The level-batched team walk (same result as getCompanyScopedChildUserIds,
// one query per hierarchy level instead of one per user).
import { getCompanyScopedChildUserIdsFast as getCompanyScopedChildUserIds, getDirectCreator } from "../shared/userHierarchy";
import { resolveCompanyEmployeeIds } from "../shared/companyAccess";
import { orderValueSql } from "../shared/saleOrderValue";
import {
  AssignmentType, PROGRESS_STATUSES, PERIOD_TYPES, ProgressStatus, TargetInput,
  computeProgress, istToday, parseDay, parseTargetInput, rangesOverlap, periodRange, periodKeyOf, periodLabelOf, isoWeekKey, fyQuarterKey,
} from "./salesTarget.rules";

// ============================================================
// Sales Target Management — core service.
//
// WHO SEES WHAT (always inside the caller's active company, from the JWT):
//   admin / owner ("user")  every target of the company
//   manager                 targets of themselves and of their team (the
//                           company-scoped creator tree, as in Leads), and
//                           team targets of their own team or sub-teams
//   employee                only their own targets, mobile app only
// Writing needs sales-target:create / update. A manager may create targets
// only for members of their own team and edit only targets they created.
//
// ACHIEVEMENT (the single definition — see shared/saleOrderValue):
//   counted orders  sale orders (quotations) of the same company whose
//                   status is "accepted" (the status that commits the sale
//                   and deducts stock), dated (IST order date, createdAt)
//                   inside the target period, owned (quotations.userId —
//                   the existing sales attribution; an order made from a
//                   lead belongs to the lead's owner) by the employee, or
//                   for a team target by the manager or anyone in their team.
//   sales amount    quotation.totalValue — after line discounts, BEFORE GST.
//   order count     distinct qualifying orders; Tally re-imports of the same
//                   document (same guid) count once.
// Achievement is always computed from the sale orders, never typed in. The
// contribution ledger (sales_target_orders) records which orders counted
// and is rebuilt idempotently (salesTarget.ledger.ts).
//
// DUPLICATES: one person/team can't have two ACTIVE targets of the same
// period type whose dates overlap (monthly + quarterly + yearly side by side
// is fine). Dashboards add up employee targets of one period type at a time,
// so no sale is counted twice in a total.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
  channel?: string | null;
}

const ADMIN_ROLES = ["admin", "user"];
export const isAdmin = (c: Caller) => ADMIN_ROLES.includes(c.role);
export const isManager = (c: Caller) => c.role === "manager";
export const isEmployee = (c: Caller) => c.role === "employee";

export const companyOf = (caller: Caller): number => {
  const id = Number(caller.companyId);
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError("No active company is associated with your account", 403);
  return id;
};

export const fullName = (u: any) =>
  [u?.firstName, u?.lastName].map((p) => String(p ?? "").trim()).filter(Boolean).join(" ") || u?.email || "Someone";

export const parseId = (value: unknown, label: string): number => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError(`Valid ${label} is required`, 400, { field: label });
  return id;
};

const can = (caller: Caller, action: "view" | "create" | "update" | "export") =>
  userHasPermission(caller.userId, caller.role, "sales-target", action);

// ── Access ───────────────────────────────────────────────────────────────

/** Gate in front of every Sales Target API (salesTarget.routes.ts). */
export const assertAccess = async (caller: Caller) => {
  if (!isAdmin(caller) && !isManager(caller) && !isEmployee(caller)) {
    throw new ServiceError("Sales Target is not available for your role", 403, { code: "SALES_TARGET_ROLE" });
  }
  if (isEmployee(caller) && caller.channel === "web") {
    throw new ServiceError("Sales Target is available in the SalesVera mobile app", 403, { code: "SALES_TARGET_MOBILE_ONLY" });
  }
  companyOf(caller);
};

/** What the app / web needs to decide which menus and buttons to show. */
export const getMyAccess = async (caller: Caller) => {
  const roleOk = isAdmin(caller) || isManager(caller) || isEmployee(caller);
  const webBlocked = isEmployee(caller) && caller.channel === "web";
  const [view, create, update, exportOk] = roleOk
    ? await Promise.all([can(caller, "view"), can(caller, "create"), can(caller, "update"), can(caller, "export")])
    : [false, false, false, false];
  const enabled = roleOk && !webBlocked && view;
  return {
    enabled,
    role: caller.role,
    scope: isAdmin(caller) ? "company" : isManager(caller) ? "team" : "self",
    canCreate: enabled && create && !isEmployee(caller),
    canUpdate: enabled && update && !isEmployee(caller),
    canExport: enabled && exportOk && !isEmployee(caller),
    periodTypes: PERIOD_TYPES,
    statuses: PROGRESS_STATUSES.map((s) => ({ value: s, label: s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) })),
    definition: SALES_DEFINITION,
  };
};

export const SALES_DEFINITION =
  "Achieved = sale orders created in the target period (IST order date) minus orders cancelled, credited to the order's owner. " +
  "Amount = order total after discounts, before GST. An order counts as soon as it is created; a cancelled, rejected or deleted order is taken off again. " +
  "If an order is cancelled after its period has ended, that closed period does not change: the amount comes off the person's current target of the same period type. Leads never count.";

// ── People & scope ───────────────────────────────────────────────────────

const teamCache = new WeakMap<object, Map<string, number[]>>();

/** A manager's team: the manager plus everyone below them in this company. */
export const teamMembers = async (managerId: number, companyId: number, cacheKey?: object): Promise<number[]> => {
  const key = `${managerId}:${companyId}`;
  const cache = cacheKey ? teamCache.get(cacheKey) ?? new Map<string, number[]>() : null;
  if (cache?.has(key)) return cache.get(key)!;
  const below = await getCompanyScopedChildUserIds(managerId, companyId);
  const ids = Array.from(new Set([managerId, ...below.map(Number)]));
  if (cache && cacheKey) {
    cache.set(key, ids);
    teamCache.set(cacheKey, cache);
  }
  return ids;
};

/** Everyone of the company the caller can see: admin → whole company; manager → self + team; employee → self. */
export const peopleInScope = async (caller: Caller): Promise<number[]> => {
  const companyId = companyOf(caller);
  if (isAdmin(caller)) {
    const [roster, team] = await Promise.all([
      resolveCompanyEmployeeIds(companyId),
      getCompanyScopedChildUserIds(caller.userId, companyId),
    ]);
    return Array.from(new Set([...roster.allIds, ...team].map(Number)));
  }
  if (isManager(caller)) return teamMembers(caller.userId, companyId);
  return [caller.userId];
};

/** SQL condition (alias t) limiting targets to what the caller may see. */
const scopeClause = async (caller: Caller, replacements: Record<string, any>): Promise<string> => {
  const companyId = companyOf(caller);
  replacements.companyId = companyId;
  if (isAdmin(caller)) return `t."companyId" = :companyId`;
  if (isManager(caller)) {
    replacements.scopePeople = await teamMembers(caller.userId, companyId);
    return `t."companyId" = :companyId AND (t."employeeId" IN (:scopePeople) OR t."teamManagerId" IN (:scopePeople))`;
  }
  replacements.scopeSelf = caller.userId;
  return `t."companyId" = :companyId AND t."employeeId" = :scopeSelf`;
};

// ── Achievement (batched) ────────────────────────────────────────────────

export interface TargetRow {
  id: number;
  companyId: number;
  name: string;
  targetType: string;
  periodType: string;
  startDate: string;
  endDate: string;
  assignmentType: AssignmentType;
  employeeId: number | null;
  teamManagerId: number | null;
  targetAmount: number | null;
  targetOrderCount: number | null;
  description: string | null;
  status: string;
  batchId: string | null;
  createdBy: number;
  updatedBy: number | null;
  createdAt: string;
  updatedAt: string;
  [k: string]: any;
}

const asDay = (v: any): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "").slice(0, 10));

export const normalizeRow = (r: any): TargetRow => ({
  ...r,
  id: Number(r.id),
  companyId: Number(r.companyId),
  startDate: asDay(r.startDate),
  endDate: asDay(r.endDate),
  employeeId: r.employeeId === null || r.employeeId === undefined ? null : Number(r.employeeId),
  teamManagerId: r.teamManagerId === null || r.teamManagerId === undefined ? null : Number(r.teamManagerId),
  targetAmount: r.targetAmount === null || r.targetAmount === undefined ? null : Number(r.targetAmount),
  targetOrderCount: r.targetOrderCount === null || r.targetOrderCount === undefined ? null : Number(r.targetOrderCount),
  createdBy: Number(r.createdBy),
});

// ── Which orders count (spec: "Sales target workflow") ─────────────────
//
// An order counts as soon as it is created (draft, sent, imported or
// accepted). Cancelling it (also rejected / deleted) takes it off again.
// A period that has ended is locked: an order cancelled AFTER its target's
// period ended still counts there, and instead comes off the person's
// current target of the same period type (DEDUCTED_ORDER_SQL).
//
// Aliases: q = quotations, t = a row with owner / s / e / c (owner id, start
// day, end day, company id) and, for deductions, tid (the target id).
export const COUNTED_ORDER_STATUSES = ["draft", "imported", "sent", "accepted"] as const;
export const CLOSED_ORDER_STATUSES = ["cancelled", "rejected", "deleted"] as const;
const list = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(", ");

/** The order's IST order date. */
export const ORDER_DAY_SQL = `(q."createdAt" AT TIME ZONE 'Asia/Kolkata')::date`;
/** The IST day it was cancelled: the cancel feature's own timestamp, else when the row last changed. */
export const CLOSED_DAY_SQL = `(COALESCE(
    CASE WHEN (q."quotation"->>'cancelledAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN (q."quotation"->>'cancelledAt')::timestamptz END,
    q."updatedAt") AT TIME ZONE 'Asia/Kolkata')::date`;

const SAME_OWNER_SQL = `q."userId" = t.owner AND q."companyId" = t.c`;
// A Tally re-import of the same document (same guid) counts once.
const NOT_A_DUPLICATE_SQL = `NOT EXISTS (
    SELECT 1 FROM "quotations" d
     WHERE q."guid" IS NOT NULL AND q."guid" <> '' AND d."guid" = q."guid" AND d."id" < q."id"
       AND d."companyId" = q."companyId" AND d."status" IN (${list(COUNTED_ORDER_STATUSES)})
  )`;

/** Orders credited to a target: created in its period, and not cancelled before the period ended. */
export const ELIGIBLE_ORDER_SQL = `
      ${SAME_OWNER_SQL}
  AND ${ORDER_DAY_SQL} BETWEEN t.s AND t.e
  AND (q."status" IN (${list(COUNTED_ORDER_STATUSES)})
       OR (q."status" IN (${list(CLOSED_ORDER_STATUSES)}) AND ${CLOSED_DAY_SQL} > t.e))
  AND ${NOT_A_DUPLICATE_SQL}`;

/** Orders created in the period and cancelled before it ended: shown struck through, not counted. */
export const CANCELLED_IN_PERIOD_SQL = `
      ${SAME_OWNER_SQL}
  AND ${ORDER_DAY_SQL} BETWEEN t.s AND t.e
  AND q."status" IN (${list(CLOSED_ORDER_STATUSES)}) AND ${CLOSED_DAY_SQL} <= t.e
  AND ${NOT_A_DUPLICATE_SQL}`;

/**
 * Orders taken OFF a target: cancelled during its period, but counted in an
 * earlier, already ended target of the same person (or team) and period type.
 * That locked target keeps the order; this one loses its amount.
 */
export const DEDUCTED_ORDER_SQL = `
      ${SAME_OWNER_SQL}
  AND q."status" IN (${list(CLOSED_ORDER_STATUSES)})
  AND ${CLOSED_DAY_SQL} BETWEEN t.s AND t.e
  AND ${ORDER_DAY_SQL} < t.s
  AND EXISTS (
    SELECT 1 FROM "sales_targets" cur
      JOIN "sales_targets" x
        ON x."companyId" = cur."companyId" AND x."periodType" = cur."periodType" AND x."assignmentType" = cur."assignmentType"
       AND x."employeeId" IS NOT DISTINCT FROM cur."employeeId" AND x."teamManagerId" IS NOT DISTINCT FROM cur."teamManagerId"
       AND x."status" = 'active' AND x."id" <> cur."id"
     WHERE cur."id" = t.tid
       AND ${ORDER_DAY_SQL} BETWEEN x."startDate" AND x."endDate"
       AND x."endDate" < ${CLOSED_DAY_SQL}
  )
  AND ${NOT_A_DUPLICATE_SQL}`;

/** The owners whose sale orders count for a target. */
export const ownersOf = async (target: TargetRow, cacheKey?: object): Promise<number[]> =>
  target.assignmentType === "team" && target.teamManagerId
    ? teamMembers(target.teamManagerId, target.companyId, cacheKey)
    : target.employeeId
      ? [target.employeeId]
      : [];

/** unnest() source of (tid, owner, s, e, c) rows for many targets at once. */
export const targetOwnerSource = async (targets: TargetRow[], replacements: Record<string, any>, cacheKey: object = {}) => {
  // Walk each team once, all teams at the same time (results are cached on cacheKey).
  const teams = new Map<string, TargetRow>();
  targets.forEach((t) => { if (t.assignmentType === "team" && t.teamManagerId) teams.set(`${t.teamManagerId}:${t.companyId}`, t); });
  await Promise.all(Array.from(teams.values()).map((t) => ownersOf(t, cacheKey)));
  const tids: number[] = [];
  const owners: number[] = [];
  const starts: string[] = [];
  const ends: string[] = [];
  const cos: number[] = [];
  for (const t of targets) {
    for (const o of await ownersOf(t, cacheKey)) {
      tids.push(t.id);
      owners.push(o);
      starts.push(t.startDate);
      ends.push(t.endDate);
      cos.push(t.companyId);
    }
  }
  if (!tids.length) return null;
  Object.assign(replacements, { tids, owners, starts, ends, cos });
  return `unnest(ARRAY[:tids]::int[], ARRAY[:owners]::int[], ARRAY[:starts]::date[], ARRAY[:ends]::date[], ARRAY[:cos]::int[]) AS t(tid, owner, s, e, c)`;
};

/** Achieved amount + order count per target, straight from the sale orders. */
export const achievementsOf = async (targets: TargetRow[], transaction?: Transaction): Promise<Map<number, { amount: number; orders: number }>> => {
  const out = new Map<number, { amount: number; orders: number }>();
  targets.forEach((t) => out.set(t.id, { amount: 0, orders: 0 }));
  const replacements: Record<string, any> = {};
  const cacheKey = {};
  const source = await targetOwnerSource(targets, replacements, cacheKey);
  if (!source) return out;
  // Credited orders minus orders cancelled late (after their own period ended).
  const rows: any[] = await sequelize.query(
    `SELECT tid, SUM("orders")::int AS "orders", SUM("amount")::float AS "amount" FROM (
       SELECT t.tid, COUNT(DISTINCT q."id") AS "orders", COALESCE(SUM(${orderValueSql("q")}), 0) AS "amount"
         FROM ${source} JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL} GROUP BY t.tid
       UNION ALL
       SELECT t.tid, -COUNT(DISTINCT q."id"), -COALESCE(SUM(${orderValueSql("q")}), 0)
         FROM ${source} JOIN "quotations" q ON ${DEDUCTED_ORDER_SQL} GROUP BY t.tid
     ) a GROUP BY tid`,
    { replacements, type: QueryTypes.SELECT, transaction }
  );
  rows.forEach((r) => out.set(Number(r.tid), { amount: Number(r.amount) || 0, orders: Number(r.orders) || 0 }));
  return out;
};

// ── Serialising ──────────────────────────────────────────────────────────

const userMap = async (ids: number[]): Promise<Map<number, any>> => {
  const unique = Array.from(new Set(ids.filter(Boolean).map(Number)));
  if (!unique.length) return new Map();
  const rows: any[] = await sequelize.query(
    `SELECT u."id", u."firstName", u."lastName", u."email", u."role", u."employeeCode", u."departmentId", u."branchId", u."status",
            d."deptName" AS "department", b."branchName" AS "branch"
       FROM "users" u
       LEFT JOIN "departments" d ON d."id" = u."departmentId"
       LEFT JOIN "branches" b ON b."id" = u."branchId"
      WHERE u."id" IN (:ids)`,
    { replacements: { ids: unique }, type: QueryTypes.SELECT }
  );
  return new Map(rows.map((r) => [Number(r.id), r]));
};

const person = (u: any) =>
  u
    ? { id: Number(u.id), name: fullName(u), email: u.email, role: u.role, employeeCode: u.employeeCode ?? null, department: u.department ?? null, branch: u.branch ?? null }
    : null;

/** Targets → API rows with assignee, creator and live progress. */
export const serialize = async (targets: TargetRow[], today = istToday()) => {
  const [ach, users] = await Promise.all([
    achievementsOf(targets),
    userMap(targets.flatMap((t) => [t.employeeId ?? 0, t.teamManagerId ?? 0, t.createdBy, t.updatedBy ?? 0])),
  ]);
  return targets.map((t) => {
    const progress = computeProgress(t, ach.get(t.id) ?? { amount: 0, orders: 0 }, today);
    const assignee = person(users.get(t.employeeId ?? t.teamManagerId ?? 0));
    return {
      id: t.id,
      name: t.name,
      targetType: t.targetType,
      periodType: t.periodType,
      startDate: t.startDate,
      endDate: t.endDate,
      periodKey: periodKeyOf(t.periodType, t.startDate),
      periodLabel: periodLabelOf(t.periodType, t.startDate, t.endDate),
      locked: t.endDate < today, // the period has ended: the target no longer changes
      assignmentType: t.assignmentType,
      employee: t.employeeId ? assignee : null,
      team: t.teamManagerId ? { manager: assignee, label: `${assignee?.name ?? "Manager"}'s team` } : null,
      assigneeName: t.teamManagerId ? `${assignee?.name ?? "Manager"}'s team` : assignee?.name ?? "—",
      targetAmount: t.targetAmount,
      targetOrderCount: t.targetOrderCount,
      description: t.description,
      batchId: t.batchId,
      createdBy: person(users.get(t.createdBy)),
      updatedBy: t.updatedBy ? person(users.get(t.updatedBy)) : null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      ...progress,
      status: t.status, // record status: active | cancelled
      progressStatus: progress.status,
    };
  });
};

// ── Reading ──────────────────────────────────────────────────────────────

const SELECT_T = `SELECT t.* FROM "sales_targets" t`;

export interface ListFilters {
  from: string | null;
  to: string | null;
  periodType: string | null;
  progressStatus: ProgressStatus[] | null;
  employeeId: number | null;
  teamManagerId: number | null;
  managerId: number | null;
  departmentId: number | null;
  branchId: number | null;
  assignmentType: AssignmentType | null;
  search: string;
  includeCancelled: boolean;
  page: number;
  limit: number;
}

const optId = (v: any, label: string) => (v === undefined || v === null || v === "" ? null : parseId(v, label));

/** Period filter: ?period=2026-W51 | 2026-12 | 2026-Q3 (financial year) | 2026, or ?from&to (IST days). */
export const parseWindow = (q: any): { from: string | null; to: string | null } => {
  const period = String(q?.period ?? "").trim().toUpperCase();
  if (period) {
    if (/^\d{4}-W\d{1,2}$/.test(period)) {
      const r = periodRange("weekly", period);
      return { from: r.startDate, to: r.endDate };
    }
    if (/^(FY)?\d{4}-Q[1-4]$/.test(period)) {
      const r = periodRange("quarterly", period);
      return { from: r.startDate, to: r.endDate };
    }
    if (/^\d{4}-\d{2}$/.test(period)) {
      const [y, m] = period.split("-").map(Number);
      if (m < 1 || m > 12) throw new ServiceError("period month must be 01-12", 400, { field: "period" });
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, "0")}` };
    }
    if (/^\d{4}$/.test(period)) return { from: `${period}-01-01`, to: `${period}-12-31` };
    throw new ServiceError("period must look like 2026-W51, 2026-12, 2026-Q3 or 2026", 400, { field: "period" });
  }
  const from = q?.from ? parseDay(q.from, "from") : null;
  const to = q?.to ? parseDay(q.to, "to") : null;
  if (from && to && to < from) throw new ServiceError("to must be on or after from", 400, { field: "to" });
  return { from, to };
};

export const parseFilters = (q: any): ListFilters => {
  const { from, to } = parseWindow(q);
  const periodType = q?.periodType ? String(q.periodType).toLowerCase() : null;
  if (periodType && !PERIOD_TYPES.includes(periodType as any)) throw new ServiceError("Unknown periodType", 400, { field: "periodType" });
  const statuses = String(q?.status ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (statuses.some((s) => !PROGRESS_STATUSES.includes(s as any))) throw new ServiceError("Unknown status", 400, { field: "status" });
  const assignmentType = q?.assignmentType ? String(q.assignmentType).toLowerCase() : null;
  if (assignmentType && !["employee", "team"].includes(assignmentType)) throw new ServiceError("assignmentType must be employee or team", 400);
  return {
    from,
    to,
    periodType,
    progressStatus: statuses.length ? (statuses as ProgressStatus[]) : null,
    employeeId: optId(q?.employeeId, "employeeId"),
    teamManagerId: optId(q?.teamId ?? q?.teamManagerId, "teamId"),
    managerId: optId(q?.managerId, "managerId"),
    departmentId: optId(q?.departmentId, "departmentId"),
    branchId: optId(q?.branchId, "branchId"),
    assignmentType: assignmentType as AssignmentType | null,
    search: String(q?.search ?? "").trim().slice(0, 100),
    includeCancelled: String(q?.includeCancelled ?? "") === "true" || statuses.includes("cancelled"),
    page: Math.max(1, Math.floor(Number(q?.page)) || 1),
    limit: Math.min(200, Math.max(1, Math.floor(Number(q?.limit)) || 20)),
  };
};

/** WHERE clause (aliases t, au) for the targets the caller may see that match the filters. */
const targetWhere = async (caller: Caller, f: ListFilters, replacements: Record<string, any>): Promise<string> => {
  const clauses = [await scopeClause(caller, replacements)];
  if (!f.includeCancelled) clauses.push(`t."status" = 'active'`);
  if (f.from) { clauses.push(`t."endDate" >= :from`); replacements.from = f.from; }
  if (f.to) { clauses.push(`t."startDate" <= :to`); replacements.to = f.to; }
  if (f.periodType) { clauses.push(`t."periodType" = :periodType`); replacements.periodType = f.periodType; }
  if (f.assignmentType) { clauses.push(`t."assignmentType" = :assignmentType`); replacements.assignmentType = f.assignmentType; }
  if (f.employeeId) { clauses.push(`t."employeeId" = :employeeId`); replacements.employeeId = f.employeeId; }
  if (f.teamManagerId) { clauses.push(`t."teamManagerId" = :teamManagerId`); replacements.teamManagerId = f.teamManagerId; }
  if (f.departmentId) { clauses.push(`au."departmentId" = :departmentId`); replacements.departmentId = f.departmentId; }
  if (f.branchId) { clauses.push(`au."branchId" = :branchId`); replacements.branchId = f.branchId; }
  if (f.managerId) {
    // Targets of the manager's team: its members' own targets and the team target.
    replacements.mgrTeam = await teamMembers(f.managerId, companyOf(caller));
    clauses.push(`(t."employeeId" IN (:mgrTeam) OR t."teamManagerId" = :managerId)`);
    replacements.managerId = f.managerId;
  }
  if (f.search) {
    clauses.push(`(t."name" ILIKE :like OR au."firstName" ILIKE :like OR au."lastName" ILIKE :like OR au."email" ILIKE :like OR au."employeeCode" ILIKE :like)`);
    replacements.like = `%${f.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  }
  return clauses.join(" AND ");
};

const TARGET_FROM = `JOIN "users" au ON au."id" = COALESCE(t."employeeId", t."teamManagerId")`;
const TARGET_ORDER = `ORDER BY t."startDate" DESC, t."id" DESC`;

/** All targets the caller may see that match the filters (before status filtering / paging). */
export const findTargets = async (caller: Caller, f: ListFilters): Promise<TargetRow[]> => {
  const replacements: Record<string, any> = {};
  const where = await targetWhere(caller, f, replacements);
  const rows: any[] = await sequelize.query(`${SELECT_T} ${TARGET_FROM} WHERE ${where} ${TARGET_ORDER} LIMIT 5000`, {
    replacements, type: QueryTypes.SELECT,
  });
  return rows.map(normalizeRow);
};

const pageInfo = (page: number, limit: number, total: number) => {
  const totalPages = Math.ceil(total / limit);
  return { page, limit, total, totalPages, hasPrev: page > 1, hasNext: page < totalPages };
};

/**
 * One page of targets. Without a status filter the database counts the rows
 * and returns only the page, so achievement is worked out for those targets
 * alone. A status (achieved, at risk…) depends on achievement, so with a
 * status filter every matching target is worked out first, then paged.
 */
export const listTargets = async (caller: Caller, query: any) => {
  const f = parseFilters(query);
  if (f.progressStatus) {
    const rows = (await serialize(await findTargets(caller, f))).filter((r) => f.progressStatus!.includes(r.progressStatus));
    const start = (f.page - 1) * f.limit;
    return { items: rows.slice(start, start + f.limit), pagination: pageInfo(f.page, f.limit, rows.length), definition: SALES_DEFINITION };
  }
  const replacements: Record<string, any> = { limit: f.limit, offset: (f.page - 1) * f.limit };
  const where = await targetWhere(caller, f, replacements);
  const [rows, count]: [any[], any[]] = await Promise.all([
    sequelize.query(`${SELECT_T} ${TARGET_FROM} WHERE ${where} ${TARGET_ORDER} LIMIT :limit OFFSET :offset`, { replacements, type: QueryTypes.SELECT }),
    sequelize.query(`SELECT COUNT(*)::int AS "total" FROM "sales_targets" t ${TARGET_FROM} WHERE ${where}`, { replacements, type: QueryTypes.SELECT }),
  ]);
  const total = Number(count[0]?.total || 0);
  return { items: await serialize(rows.map(normalizeRow)), pagination: pageInfo(f.page, f.limit, total), definition: SALES_DEFINITION };
};

/** One target the caller may see (404 otherwise — never reveals other companies' ids). */
export const findVisibleTarget = async (caller: Caller, id: number, transaction?: Transaction, lock = false): Promise<TargetRow> => {
  const replacements: Record<string, any> = { id };
  const scope = await scopeClause(caller, replacements);
  const rows: any[] = await sequelize.query(`${SELECT_T} WHERE t."id" = :id AND ${scope}${lock ? " FOR UPDATE" : ""}`, {
    replacements, type: QueryTypes.SELECT, transaction,
  });
  if (!rows.length) throw new ServiceError("Target not found", 404);
  return normalizeRow(rows[0]);
};

export const getTargetDetails = async (caller: Caller, id: number) => {
  const target = await findVisibleTarget(caller, id);
  const [row] = await serialize([target]);
  const perms = await editRights(caller, target);
  return { ...row, permissions: perms, definition: SALES_DEFINITION };
};

/**
 * GET /:id/orders — the target's orders and cancellations (live):
 *   counted     created in the period, counts (+amount)
 *   cancelled   created in the period, cancelled before it ended: shown
 *               struck through, does not count
 *   deducted    an older order cancelled during this period, after its own
 *               (locked) period ended: taken off this target (−amount)
 * An order cancelled after THIS target's period ended stays counted here
 * (cancelled: true, counted: true) — a locked period never changes.
 */
export const getTargetOrders = async (caller: Caller, id: number, query: any = {}) => {
  const target = await findVisibleTarget(caller, id);
  const replacements: Record<string, any> = {};
  const source = await targetOwnerSource([target], replacements);
  const limit = Math.min(200, Math.max(1, Math.floor(Number(query.limit)) || 50));
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const empty = { counted: 0, countedAmount: 0, cancelled: 0, cancelledAmount: 0, deducted: 0, deductedAmount: 0 };
  if (!source) return { items: [], summary: empty, pagination: { page, limit, total: 0, totalPages: 0 } };
  const cols = `q."id", q."quotationNumber", q."customerName", q."status", q."createdAt", q."userId",
                ${ORDER_DAY_SQL} AS "orderDate", ${orderValueSql("q")}::float AS "amount",
                CASE WHEN q."status" IN (${list(CLOSED_ORDER_STATUSES)}) THEN ${CLOSED_DAY_SQL} END AS "cancelledOn",
                COALESCE(q."quotation"->>'leadId', q."quotation"->'quotation'->>'leadId') AS "leadId"`;
  const union = `
    SELECT ${cols}, 'counted' AS "kind", ${ORDER_DAY_SQL} AS "eventDate" FROM ${source} JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL}
    UNION ALL
    SELECT ${cols}, 'cancelled', ${CLOSED_DAY_SQL} FROM ${source} JOIN "quotations" q ON ${CANCELLED_IN_PERIOD_SQL}
    UNION ALL
    SELECT ${cols}, 'deducted', ${CLOSED_DAY_SQL} FROM ${source} JOIN "quotations" q ON ${DEDUCTED_ORDER_SQL}`;
  const [rows, sums]: [any[], any[]] = await Promise.all([
    sequelize.query(
      `SELECT o.*, ou."firstName", ou."lastName", ou."email"
         FROM (${union}) o JOIN "users" ou ON ou."id" = o."userId"
        ORDER BY o."eventDate" DESC, o."createdAt" DESC, o."id" DESC
        LIMIT :limit OFFSET :offset`,
      { replacements: { ...replacements, limit, offset: (page - 1) * limit }, type: QueryTypes.SELECT }
    ),
    sequelize.query(`SELECT o."kind", COUNT(*)::int AS "n", COALESCE(SUM(o."amount"), 0)::float AS "amount" FROM (${union}) o GROUP BY o."kind"`, { replacements, type: QueryTypes.SELECT }),
  ]);
  const r2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;
  const sum = (k: string) => sums.find((x) => x.kind === k) ?? { n: 0, amount: 0 };
  const summary = {
    counted: Number(sum("counted").n), countedAmount: r2(sum("counted").amount),
    cancelled: Number(sum("cancelled").n), cancelledAmount: r2(sum("cancelled").amount),
    deducted: Number(sum("deducted").n), deductedAmount: r2(sum("deducted").amount),
  };
  const total = summary.counted + summary.cancelled + summary.deducted;
  return {
    items: rows.map((r) => {
      const amount = r2(r.amount);
      const kind = r.kind as "counted" | "cancelled" | "deducted";
      const cancelled = r.cancelledOn !== null && r.cancelledOn !== undefined;
      return {
        id: Number(r.id),
        number: r.quotationNumber,
        customerName: r.customerName,
        status: r.status,
        orderDate: asDay(r.orderDate),
        amount,
        kind,
        counted: kind === "counted",
        cancelled, // show struck through
        cancelledOn: cancelled ? asDay(r.cancelledOn) : null,
        countedAmount: kind === "counted" ? amount : kind === "deducted" ? -amount : 0,
        note:
          kind === "cancelled" ? "Cancelled — not counted"
          : kind === "deducted" ? "Cancelled after its own period ended — taken off this target"
          : cancelled ? "Cancelled after this period ended — still counted here (period locked)"
          : null,
        leadId: r.leadId ? Number(r.leadId) : null,
        owner: { id: Number(r.userId), name: fullName(r), email: r.email },
      };
    }),
    summary,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const getTargetHistory = async (caller: Caller, id: number) => {
  await findVisibleTarget(caller, id);
  const rows: any[] = await sequelize.query(
    `SELECT h.*, u."firstName", u."lastName", u."email", u."role"
       FROM "sales_target_history" h
       LEFT JOIN "users" u ON u."id" = h."changedBy"
      WHERE h."targetId" = :id
      ORDER BY h."changedAt" DESC, h."id" DESC`,
    { replacements: { id }, type: QueryTypes.SELECT }
  );
  return rows.map((h) => ({
    id: Number(h.id),
    action: h.action,
    previousValue: h.previousValue ?? null,
    newValue: h.newValue ?? null,
    changedAt: h.changedAt,
    changedBy: h.changedBy ? { id: Number(h.changedBy), name: fullName(h), email: h.email, role: h.role } : null,
  }));
};

// ── Writing ──────────────────────────────────────────────────────────────

/** Can the caller edit this target? (also used for the buttons). */
export const editRights = async (caller: Caller, target: TargetRow) => {
  const ended = target.endDate < istToday();
  let ok = !isEmployee(caller) && target.status === "active" && (await can(caller, "update"));
  if (ok && isManager(caller)) ok = target.createdBy === caller.userId; // admin-created targets stay admin's
  return { canEdit: ok && !ended, canCancel: ok, canViewHistory: true, editBlockedReason: ended ? "The target period has ended" : null };
};

interface Assignee {
  type: AssignmentType;
  id: number;
  user: any;
}

/** Validates who a target is for. Admin: active employees / managers of the company. Manager: their team only (not themselves). */
const resolveAssignees = async (caller: Caller, body: any): Promise<Assignee[]> => {
  const companyId = companyOf(caller);
  const type = String(body?.assignmentType ?? (body?.teamManagerId || body?.teamId ? "team" : "employee")).toLowerCase() as AssignmentType;
  if (!["employee", "team"].includes(type)) throw new ServiceError("assignmentType must be employee or team", 400, { field: "assignmentType" });

  let ids: number[];
  if (type === "team") {
    ids = [parseId(body?.teamManagerId ?? body?.teamId, "teamManagerId")];
  } else {
    const raw = Array.isArray(body?.employeeIds) ? body.employeeIds : body?.employeeId !== undefined ? [body.employeeId] : [];
    if (!raw.length) throw new ServiceError("Choose at least one employee", 400, { field: "employeeIds" });
    if (raw.length > 200) throw new ServiceError("At most 200 employees at a time", 400, { field: "employeeIds" });
    ids = Array.from(new Set(raw.map((v: unknown) => parseId(v, "employeeId"))));
  }

  const allowed = new Set(await peopleInScope(caller));
  if (isManager(caller)) allowed.delete(caller.userId); // no self-assigned targets
  const rows: any[] = await sequelize.query(`SELECT "id", "role", "status", "firstName", "lastName", "email" FROM "users" WHERE "id" IN (:ids)`, {
    replacements: { ids }, type: QueryTypes.SELECT,
  });
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const refused = ids.filter((id) => {
    const u = byId.get(id);
    if (!u || !allowed.has(id) || u.status !== "active") return true;
    return type === "team" ? u.role !== "manager" : !["employee", "manager"].includes(u.role);
  });
  if (refused.length) {
    throw new ServiceError(
      type === "team"
        ? isManager(caller) ? "You can set a team target only for a manager inside your team" : "Choose an active manager of your company for a team target"
        : isManager(caller) ? "You can assign targets only to active members of your team" : "Choose active employees or managers of your company",
      isManager(caller) ? 403 : 400,
      { code: "ASSIGNEE_NOT_ALLOWED", field: type === "team" ? "teamManagerId" : "employeeIds", userIds: refused }
    );
  }
  return ids.map((id) => ({ type, id, user: byId.get(id) }));
};

const lockAssignee = (type: AssignmentType, id: number, transaction: Transaction) =>
  sequelize.query(`SELECT pg_advisory_xact_lock(hashtext(:k))`, { replacements: { k: `sales_target:${type}:${id}` }, transaction });

/** 409 if the assignee already has an active target of this period type overlapping these dates. */
const assertNoOverlap = async (type: AssignmentType, id: number, input: TargetInput, companyId: number, transaction: Transaction, exceptId?: number) => {
  const col = type === "team" ? "teamManagerId" : "employeeId";
  const rows: any[] = await sequelize.query(
    `SELECT "id", "name", "startDate", "endDate" FROM "sales_targets"
      WHERE "companyId" = :companyId AND "${col}" = :id AND "status" = 'active' AND "periodType" = :periodType
        AND "startDate" <= :endDate AND "endDate" >= :startDate ${exceptId ? `AND "id" <> :exceptId` : ""}
      LIMIT 1`,
    { replacements: { companyId, id, periodType: input.periodType, startDate: input.startDate, endDate: input.endDate, exceptId }, type: QueryTypes.SELECT, transaction }
  );
  if (rows.length) {
    const c = normalizeRow({ ...rows[0], companyId });
    throw new ServiceError(
      `There is already an active ${input.periodType} target ("${c.name}", ${c.startDate} to ${c.endDate}) for this ${type === "team" ? "team" : "person"} in these dates`,
      409,
      { code: "DUPLICATE_TARGET", conflictingTargetId: Number(c.id), assigneeId: id }
    );
  }
};

export const SNAPSHOT_FIELDS = ["name", "periodType", "startDate", "endDate", "targetType", "targetAmount", "targetOrderCount", "description", "assignmentType", "employeeId", "teamManagerId", "status"] as const;

export const snapshot = (t: any) => Object.fromEntries(SNAPSHOT_FIELDS.map((k) => [k, t[k] ?? null]));

export const addHistory = (targetId: number, action: string, prev: any, next: any, changedBy: number, transaction?: Transaction) =>
  sequelize.query(
    `INSERT INTO "sales_target_history" ("targetId", "action", "previousValue", "newValue", "changedBy") VALUES (:targetId, :action, :prev::jsonb, :next::jsonb, :changedBy)`,
    { replacements: { targetId, action, prev: prev === null ? null : JSON.stringify(prev), next: next === null ? null : JSON.stringify(next), changedBy }, transaction }
  );

/** Hooks filled in by salesTarget.ledger.ts (kept out of here to avoid an import cycle). */
export const afterWrite: { recalc: (ids: number[]) => void; notify: (kind: "assigned" | "updated", ids: number[], actorId: number) => void } = {
  recalc: () => {},
  notify: () => {},
};

/** POST /sales-targets — one target per employee (multi-select), or one team target. All or nothing. */
export const createTargets = async (caller: Caller, body: any) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't create targets", 403);
  if (!(await can(caller, "create"))) throw new ServiceError("You don't have 'sales-target:create' permission", 403);
  const companyId = companyOf(caller);
  const input = parseTargetInput(body);
  const assignees = await resolveAssignees(caller, body);
  const batchId = assignees.length > 1 ? crypto.randomUUID() : null;

  const ids = await sequelize.transaction(async (transaction) => {
    const created: number[] = [];
    for (const a of assignees.sort((x, y) => x.id - y.id)) {
      await lockAssignee(a.type, a.id, transaction);
      await assertNoOverlap(a.type, a.id, input, companyId, transaction);
      const [row]: any = await sequelize.query(
        `INSERT INTO "sales_targets" ("companyId", "name", "targetType", "periodType", "startDate", "endDate", "assignmentType", "employeeId", "teamManagerId",
                                      "targetAmount", "targetOrderCount", "description", "status", "batchId", "createdBy")
         VALUES (:companyId, :name, :targetType, :periodType, :startDate, :endDate, :assignmentType, :employeeId, :teamManagerId,
                 :targetAmount, :targetOrderCount, :description, 'active', :batchId, :createdBy)
         RETURNING *`,
        {
          replacements: {
            companyId, ...input, assignmentType: a.type,
            employeeId: a.type === "employee" ? a.id : null,
            teamManagerId: a.type === "team" ? a.id : null,
            batchId, createdBy: caller.userId,
          },
          type: QueryTypes.SELECT, transaction,
        }
      );
      const t = normalizeRow(row);
      await addHistory(t.id, "CREATED", null, snapshot(t), caller.userId, transaction);
      created.push(t.id);
    }
    return created;
  });

  afterWrite.recalc(ids);
  afterWrite.notify("assigned", ids, caller.userId);
  const rows: any[] = await sequelize.query(`${SELECT_T} WHERE t."id" IN (:ids) ORDER BY t."id"`, { replacements: { ids }, type: QueryTypes.SELECT });
  return { created: ids.length, batchId, targets: await serialize(rows.map(normalizeRow)) };
};

/** PATCH /sales-targets/:id — edit (before or during the period) or cancel (status: "cancelled"). Every change is audited. */
export const updateTarget = async (caller: Caller, id: number, body: any) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't edit targets", 403);
  if (!(await can(caller, "update"))) throw new ServiceError("You don't have 'sales-target:update' permission", 403);
  const companyId = companyOf(caller);
  const allowedKeys = new Set(["name", "periodType", "period", "startDate", "endDate", "targetAmount", "targetOrderCount", "description", "status", "employeeId", "teamManagerId", "teamId"]);
  const unknown = Object.keys(body ?? {}).filter((k) => !allowedKeys.has(k));
  if (unknown.length) throw new ServiceError(`These fields can't be changed: ${unknown.join(", ")}`, 400, { fields: unknown });

  const result = await sequelize.transaction(async (transaction) => {
    const current = await findVisibleTarget(caller, id, transaction, true);
    const rights = await editRights(caller, current);
    if (!rights.canCancel) {
      throw new ServiceError(
        current.status !== "active" ? "This target is cancelled" : isManager(caller) ? "You can only change targets you created" : "You can't change this target",
        current.status !== "active" ? 400 : 403
      );
    }

    if (String(body?.status ?? "").toLowerCase() === "cancelled") {
      await sequelize.query(`UPDATE "sales_targets" SET "status" = 'cancelled', "updatedBy" = :by, "updatedAt" = NOW() WHERE "id" = :id`, { replacements: { id, by: caller.userId }, transaction });
      await addHistory(id, "CANCELLED", snapshot(current), { ...snapshot(current), status: "cancelled" }, caller.userId, transaction);
      return { kind: "cancelled" as const, reassigned: false };
    }
    if (body?.status !== undefined && String(body.status).toLowerCase() !== "active") throw new ServiceError("status can only be set to cancelled", 400, { field: "status" });
    if (!rights.canEdit) throw new ServiceError(rights.editBlockedReason || "This target can't be edited", 400, { code: "TARGET_ENDED" });

    const input = parseTargetInput(body, current as any);
    let assigneeType = current.assignmentType;
    let assigneeId = (current.employeeId ?? current.teamManagerId)!;
    const wantsReassign =
      (current.assignmentType === "employee" && body?.employeeId !== undefined && Number(body.employeeId) !== current.employeeId) ||
      (current.assignmentType === "team" && (body?.teamManagerId ?? body?.teamId) !== undefined && Number(body.teamManagerId ?? body.teamId) !== current.teamManagerId);
    if (wantsReassign) {
      const [a] = await resolveAssignees(caller, current.assignmentType === "team"
        ? { assignmentType: "team", teamManagerId: body.teamManagerId ?? body.teamId }
        : { assignmentType: "employee", employeeId: body.employeeId });
      assigneeType = a.type;
      assigneeId = a.id;
    }
    await lockAssignee(assigneeType, assigneeId, transaction);
    await assertNoOverlap(assigneeType, assigneeId, input, companyId, transaction, id);

    const next = {
      ...current, ...input,
      employeeId: assigneeType === "employee" ? assigneeId : null,
      teamManagerId: assigneeType === "team" ? assigneeId : null,
    };
    const before = snapshot(current);
    const after = snapshot(next);
    const changed = SNAPSHOT_FIELDS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (!changed.length) return { kind: "unchanged" as const, reassigned: false };

    await sequelize.query(
      `UPDATE "sales_targets" SET "name" = :name, "periodType" = :periodType, "startDate" = :startDate, "endDate" = :endDate, "targetType" = :targetType,
              "targetAmount" = :targetAmount, "targetOrderCount" = :targetOrderCount, "description" = :description,
              "employeeId" = :employeeId, "teamManagerId" = :teamManagerId, "updatedBy" = :by, "updatedAt" = NOW()
        WHERE "id" = :id`,
      { replacements: { ...input, employeeId: next.employeeId, teamManagerId: next.teamManagerId, by: caller.userId, id }, transaction }
    );
    const pick = (o: any, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]));
    const periodKeys = ["periodType", "startDate", "endDate"];
    const assignKeys = ["employeeId", "teamManagerId"];
    const otherKeys = changed.filter((k) => !periodKeys.includes(k) && !assignKeys.includes(k));
    if (changed.some((k) => assignKeys.includes(k))) await addHistory(id, "REASSIGNED", pick(before, assignKeys), pick(after, assignKeys), caller.userId, transaction);
    if (changed.some((k) => periodKeys.includes(k))) await addHistory(id, "PERIOD_CHANGED", pick(before, periodKeys), pick(after, periodKeys), caller.userId, transaction);
    if (otherKeys.length) await addHistory(id, "UPDATED", pick(before, otherKeys), pick(after, otherKeys), caller.userId, transaction);
    return { kind: "updated" as const, reassigned: changed.some((k) => assignKeys.includes(k)) };
  });

  if (result.kind !== "unchanged") {
    afterWrite.recalc([id]);
    if (result.kind === "updated") afterWrite.notify(result.reassigned ? "assigned" : "updated", [id], caller.userId);
  }
  return { ...(await getTargetDetails(caller, id)), change: result.kind };
};

// ── Lookups ──────────────────────────────────────────────────────────────

/** People a target can be given to: employees (and managers) and managers' teams. */
export const getAssigneeOptions = async (caller: Caller) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't assign targets", 403);
  const pool = new Set(await peopleInScope(caller));
  if (isManager(caller)) pool.delete(caller.userId);
  if (!pool.size) return { employees: [], teams: [] };
  const users = await userMap(Array.from(pool));
  const active = Array.from(users.values()).filter((u) => u.status === "active" && ["employee", "manager"].includes(u.role));
  const sorted = active.sort((a, b) => fullName(a).localeCompare(fullName(b)));
  const managers = sorted.filter((u) => u.role === "manager");
  const teamSizes = await Promise.all(managers.map(async (m) => (await teamMembers(Number(m.id), companyOf(caller))).length - 1));
  return {
    employees: sorted.map((u) => person(u)),
    teams: managers.map((m, i) => ({ managerId: Number(m.id), label: `${fullName(m)}'s team`, manager: person(m), members: teamSizes[i] })),
  };
};

/**
 * GET /sales-targets/options/filters — what the dashboard filters offer the
 * caller (admin: the company; manager: their own team): period types, ready
 * period choices with labels, branches and teams. Employees: 403.
 */
export const getFilterOptions = async (caller: Caller) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can only see their own target", 403);
  const companyId = companyOf(caller);
  const people = await peopleInScope(caller);
  const [branches, managers]: [any[], any[]] = people.length
    ? await Promise.all([
        sequelize.query(
          `SELECT b."id", b."branchName" AS "name" FROM "branches" b
            WHERE b."companyId" = :companyId ${isAdmin(caller) ? "" : `AND b."id" IN (SELECT u."branchId" FROM "users" u WHERE u."id" IN (:people))`}
            ORDER BY b."branchName"`,
          { replacements: { companyId, people }, type: QueryTypes.SELECT }
        ),
        sequelize.query(
          `SELECT u."id", u."firstName", u."lastName", u."email" FROM "users" u
            WHERE u."id" IN (:people) AND u."role" = 'manager' AND u."status" = 'active'
            ORDER BY u."firstName", u."lastName"`,
          { replacements: { people }, type: QueryTypes.SELECT }
        ),
      ])
    : [[], []];
  const sizes = await Promise.all(managers.map(async (m) => (await teamMembers(Number(m.id), companyId)).length - 1));
  const today = istToday();
  const shiftDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const prevMonth = (() => { const [y, m] = today.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`; })();
  const choice = (periodType: "weekly" | "monthly" | "quarterly" | "yearly", key: string, name: string) => {
    const r = periodRange(periodType, key);
    return { periodType, period: key, name, label: periodLabelOf(periodType, r.startDate, r.endDate), from: r.startDate, to: r.endDate };
  };
  const thisQ = fyQuarterKey(today);
  const prevQ = fyQuarterKey(shiftDays(periodRange("quarterly", thisQ).startDate, -1));
  return {
    periodTypes: [
      { value: "weekly", label: "Weekly" }, { value: "monthly", label: "Monthly" }, { value: "quarterly", label: "Quarterly" },
      { value: "yearly", label: "Yearly" }, { value: "custom", label: "Custom" },
    ],
    periods: [
      choice("weekly", isoWeekKey(today), "This week"),
      choice("weekly", isoWeekKey(shiftDays(today, -7)), "Last week"),
      choice("monthly", today.slice(0, 7), "This month"),
      choice("monthly", prevMonth, "Last month"),
      choice("quarterly", thisQ, "This quarter"),
      choice("quarterly", prevQ, "Last quarter"),
      choice("yearly", today.slice(0, 4), "This year"),
    ],
    branches: branches.map((b) => ({ id: Number(b.id), name: b.name })),
    teams: managers.map((m, i) => ({ managerId: Number(m.id), label: `${fullName(m)}'s team`, members: sizes[i] })),
  };
};

// ── Personal & employee views ────────────────────────────────────────────

/** Sales of a set of owners per bucket (day / week / month), from qualifying orders only. */
export const salesSeries = async (owners: number[], companyId: number, from: string, to: string, bucket: "day" | "week" | "month") => {
  if (!owners.length) return [];
  const rows: any[] = await sequelize.query(
    `SELECT to_char(date_trunc(:bucket, (q."createdAt" AT TIME ZONE 'Asia/Kolkata')::date), 'YYYY-MM-DD') AS "bucket",
            COUNT(DISTINCT q."id")::int AS "orders", COALESCE(SUM(${orderValueSql("q")}), 0)::float AS "amount"
       FROM unnest(ARRAY[:owners]::int[]) AS t(owner)
       CROSS JOIN LATERAL (SELECT :companyId::int AS c, :from::date AS s, :to::date AS e) p
       JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL.replace(/t\.c\b/g, "p.c").replace(/t\.s\b/g, "p.s").replace(/t\.e\b/g, "p.e")}
      GROUP BY 1 ORDER BY 1`,
    { replacements: { owners, companyId, from, to, bucket }, type: QueryTypes.SELECT }
  );
  return rows.map((r) => ({ bucket: r.bucket, orders: Number(r.orders) || 0, amount: Math.round((Number(r.amount) || 0) * 100) / 100 }));
};

const addMonths = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
};

/** The targets of one person, split into current / upcoming / past, plus their recent performance. */
const personalView = async (userId: number, companyId: number, query: any = {}) => {
  const today = istToday();
  const rows: any[] = await sequelize.query(
    `${SELECT_T} WHERE t."companyId" = :companyId AND t."employeeId" = :userId AND t."status" = 'active' ORDER BY t."startDate" DESC, t."id" DESC LIMIT 500`,
    { replacements: { companyId, userId }, type: QueryTypes.SELECT }
  );
  const all = await serialize(rows.map(normalizeRow), today);
  const current = all.filter((t) => t.startDate <= today && t.endDate >= today);
  const upcoming = all.filter((t) => t.startDate > today).reverse();
  const history = all.filter((t) => t.endDate < today);
  const bucket = (["day", "week", "month"].includes(String(query.group)) ? String(query.group) : "month") as "day" | "week" | "month";
  const seriesFrom = bucket === "day" ? addMonths(today, 0) : bucket === "week" ? addMonths(today, -2) : addMonths(today, -5);
  const [series, recent] = await Promise.all([
    salesSeries([userId], companyId, seriesFrom, today, bucket),
    sequelize.query(
      `SELECT q."id", q."quotationNumber", q."customerName", (q."createdAt" AT TIME ZONE 'Asia/Kolkata')::date AS "orderDate", ${orderValueSql("q")}::float AS "amount"
         FROM (SELECT :userId::int AS owner, :companyId::int AS c, :from::date AS s, :to::date AS e) t
         JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL}
        ORDER BY q."createdAt" DESC LIMIT 10`,
      { replacements: { userId, companyId, from: addMonths(today, -11), to: today }, type: QueryTypes.SELECT }
    ) as Promise<any[]>,
  ]);
  return {
    current: current[0] ?? null,
    currentTargets: current,
    upcoming,
    history,
    performance: { group: bucket, from: seriesFrom, to: today, series },
    recentOrders: recent.map((r) => ({ id: Number(r.id), number: r.quotationNumber, customerName: r.customerName, orderDate: asDay(r.orderDate), amount: Math.round((Number(r.amount) || 0) * 100) / 100 })),
    definition: SALES_DEFINITION,
  };
};

/** GET /sales-targets/mine — the caller's own targets (employee app "My Sales Target"; also a manager's own). */
export const getMine = async (caller: Caller, query: any) => personalView(caller.userId, companyOf(caller), query);

/** GET /sales-targets/employees/:userId — admin / manager view of one person (profile, targets, orders, trend). */
export const getEmployeeTargets = async (caller: Caller, userIdRaw: unknown, query: any) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can only see their own target", 403);
  const userId = parseId(userIdRaw, "userId");
  const companyId = companyOf(caller);
  if (!(await peopleInScope(caller)).includes(userId)) throw new ServiceError("Employee not found in your scope", 404);
  const [users, manager, view] = await Promise.all([userMap([userId]), getDirectCreator(userId), personalView(userId, companyId, query)]);
  const u = users.get(userId);
  if (!u) throw new ServiceError("Employee not found", 404);
  const mgr = manager && manager.role === "manager" ? (await userMap([manager.id])).get(manager.id) : null;
  return { employee: { ...person(u), status: u.status, manager: person(mgr) }, ...view };
};

/** Everyone of a target's audience (for notifications): the employee, or the team's manager. */
export const assigneeIdOf = (t: TargetRow) => (t.employeeId ?? t.teamManagerId) as number;

export const loadTargets = async (ids: number[], transaction?: Transaction): Promise<TargetRow[]> => {
  if (!ids.length) return [];
  const rows: any[] = await sequelize.query(`${SELECT_T} WHERE t."id" IN (:ids)`, { replacements: { ids }, type: QueryTypes.SELECT, transaction });
  return rows.map(normalizeRow);
};

export { rangesOverlap };
