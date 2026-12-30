import crypto from "crypto";
import { QueryTypes, Transaction } from "sequelize";
import { sequelize } from "../../config/dbConnection";
import { userHasPermission } from "../../config/checkPermission";
import { ServiceError } from "../shared/serviceError";
// The level-batched team walk (same result as getCompanyScopedChildUserIds,
// one query per hierarchy level instead of one per user).
import { getCompanyScopedChildUserIdsFast as getCompanyScopedChildUserIds, getDirectCreator } from "../shared/userHierarchy";
import { resolveCompanyEmployeeIds } from "../shared/companyAccess";
import { orderNetSql as orderValueSql } from "../shared/saleOrderValue"; // net, pre-GST (see saleOrderValue)
import { orderNet, productContribution, pace, toPaise } from "./salesTarget.math";
import {
  AssignmentType, PROGRESS_STATUSES, PERIOD_TYPES, ProgressStatus, TargetInput,
  computeProgress, istToday, parseDay, parseTargetInput, rangesOverlap, periodRange, periodKeyOf, periodLabelOf, isoWeekKey, fyQuarterKey, fyHalfKey, fyKey,
} from "./salesTarget.rules";
import { fillTrend, isJustStarted, pickMainTarget, targetForDay, trendWindow } from "./salesTarget.mine.rules";

// ============================================================
// Sales Target Management — core service.
//
// WHO SEES WHAT (always inside the caller's active company, from the JWT):
//   admin / owner ("user")  every target of the company
//   manager                 targets of themselves and of their team (the
//                           company-scoped creator tree, as in Leads), and
//                           team targets of their own team or sub-teams
//   employee                only their own targets (mobile app and web)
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
  companyOf(caller);
};

/** What the app / web needs to decide which menus and buttons to show. */
export const getMyAccess = async (caller: Caller) => {
  const roleOk = isAdmin(caller) || isManager(caller) || isEmployee(caller);
  const [view, create, update, exportOk] = roleOk
    ? await Promise.all([can(caller, "view"), can(caller, "create"), can(caller, "update"), can(caller, "export")])
    : [false, false, false, false];
  const enabled = roleOk && view;
  return {
    enabled,
    role: caller.role,
    scope: isAdmin(caller) ? "company" : isManager(caller) ? "team" : "self",
    canCreate: enabled && create && !isEmployee(caller),
    canUpdate: enabled && update && !isEmployee(caller),
    canExport: enabled && exportOk && !isEmployee(caller),
    canBulkAssign: enabled && create && !isEmployee(caller) && (await userHasPermission(caller.userId, caller.role, "sales-target", "bulk_assign")),
    incentives: {
      view: roleOk && (await userHasPermission(caller.userId, caller.role, "incentive", "view")),
      viewTeam: roleOk && !isEmployee(caller) && (await userHasPermission(caller.userId, caller.role, "incentive", "view_team")),
      manage: roleOk && !isEmployee(caller) && (await userHasPermission(caller.userId, caller.role, "incentive", "manage")),
    },
    amountBasis: "net_pre_gst",
    periodTypes: PERIOD_TYPES,
    statuses: PROGRESS_STATUSES.map((s) => ({ value: s, label: s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) })),
    definition: SALES_DEFINITION,
  };
};

export const SALES_DEFINITION =
  "Achieved = sale orders created in the target period (IST order date) minus orders cancelled, credited to the order's owner. " +
  "Amount = NET sales: order lines after their discounts, minus the order discount's pre-GST share, before GST (product targets count only the matching lines). An order counts as soon as it is created; a cancelled, rejected or deleted order is taken off again. " +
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
  targetQuantity: r.targetQuantity === null || r.targetQuantity === undefined ? null : Number(r.targetQuantity),
  scope: r.scope ?? "overall",
  productKey: r.productKey ?? "",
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
       AND x."scope" = cur."scope" AND x."productKey" = cur."productKey" -- same product basis only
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
export type Achieved = { amount: number; orders: number; quantity?: number };

/**
 * Product targets: only the matching lines' net and quantity, and only orders
 * with a matching line count as orders (one order with three lines of the
 * product is one order). Same eligibility / late-deduction rules.
 */
const productAchievementsOf = async (targets: TargetRow[], out: Map<number, Achieved>, transaction?: Transaction) => {
  const replacements: Record<string, any> = {};
  const source = await targetOwnerSource(targets, replacements, {});
  if (!source) return;
  const rows: any[] = await sequelize.query(
    `SELECT DISTINCT t.tid, q."id", 1 AS "sign", q."quotation"::text AS "doc" FROM ${source} JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL}
     UNION ALL
     SELECT DISTINCT t.tid, q."id", -1, q."quotation"::text FROM ${source} JOIN "quotations" q ON ${DEDUCTED_ORDER_SQL}`,
    { replacements, type: QueryTypes.SELECT, transaction }
  );
  const ids = new Map(targets.map((t) => [t.id, productIdsOf(t)]));
  const paise = new Map<number, number>();
  for (const r of rows) {
    const tid = Number(r.tid);
    let doc: any = {};
    try { doc = JSON.parse(r.doc || "{}"); } catch { /* unreadable order: counts nothing */ }
    const c = productContribution(orderNet(doc), ids.get(tid) ?? new Set());
    if (!c.counts) continue;
    const sign = Number(r.sign);
    const a = out.get(tid)!;
    paise.set(tid, (paise.get(tid) ?? 0) + sign * c.netPaise);
    a.orders += sign;
    a.quantity = Math.round(((a.quantity ?? 0) + sign * c.quantity) * 1000) / 1000;
  }
  paise.forEach((p, tid) => (out.get(tid)!.amount = p / 100));
};

export const achievementsOf = async (all: TargetRow[], transaction?: Transaction): Promise<Map<number, Achieved>> => {
  const out = new Map<number, Achieved>();
  all.forEach((t) => out.set(t.id, { amount: 0, orders: 0, quantity: 0 }));
  const product = all.filter((t) => t.scope === "product" && t.productKey);
  if (product.length) await productAchievementsOf(product, out, transaction);
  const targets = all.filter((t) => !(t.scope === "product" && t.productKey));
  const replacements: Record<string, any> = {};
  const cacheKey = {};
  const source = targets.length ? await targetOwnerSource(targets, replacements, cacheKey) : null;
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
  rows.forEach((r) => out.set(Number(r.tid), { amount: Number(r.amount) || 0, orders: Number(r.orders) || 0, quantity: 0 }));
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

/** pace() in paise → rupees for the API. */
const money = (p: ReturnType<typeof pace>) => {
  const r = (v: number | null) => (v === null ? null : v / 100);
  return { ...p, goal: r(p.goal)!, achieved: r(p.achieved)!, remaining: r(p.remaining)!, plannedDaily: r(p.plannedDaily)!, actualDaily: r(p.actualDaily), requiredDaily: r(p.requiredDaily), expectedByToday: r(p.expectedByToday)!, aheadBy: r(p.aheadBy)!, projected: r(p.projected) };
};
/** Quantity pace computed in thousandths → units. */
const scaleQty = (p: any) => {
  const r = (v: number | null) => (v === null || v === undefined ? null : v / 1000);
  const { scale, ...rest } = p;
  return { ...rest, goal: r(p.goal), achieved: r(p.achieved), remaining: r(p.remaining), plannedDaily: r(p.plannedDaily), actualDaily: r(p.actualDaily), requiredDaily: r(p.requiredDaily), expectedByToday: r(p.expectedByToday), aheadBy: r(p.aheadBy), projected: r(p.projected) };
};

/** Targets → API rows with assignee, creator and live progress. */
export const serialize = async (targets: TargetRow[], today = istToday()) => {
  const parentIds = Array.from(new Set(targets.map((t) => Number(t.parentTargetId)).filter(Boolean)));
  const [ach, users, parents] = await Promise.all([
    achievementsOf(targets),
    userMap(targets.flatMap((t) => [t.employeeId ?? 0, t.teamManagerId ?? 0, t.createdBy, t.updatedBy ?? 0])),
    parentIds.length
      ? (sequelize.query(`SELECT "id", "name" FROM "sales_targets" WHERE "id" IN (:parentIds)`, { replacements: { parentIds }, type: QueryTypes.SELECT }) as Promise<any[]>)
      : Promise.resolve([] as any[]),
  ]);
  const parentName = new Map(parents.map((p: any) => [Number(p.id), p.name]));
  const productIds = Array.from(new Set(targets.flatMap((t) => Array.from(productIdsOf(t)))));
  const productRows: any[] = productIds.length
    ? await sequelize.query(`SELECT "id", "sub_category_name" AS "name", COALESCE(NULLIF("baseUnit", ''), NULLIF("unit", '')) AS "unit" FROM "sub_categories" WHERE "id" IN (:productIds)`, { replacements: { productIds }, type: QueryTypes.SELECT })
    : [];
  const productName = new Map(productRows.map((p) => [Number(p.id), { id: Number(p.id), name: p.name, unit: p.unit ?? null }]));
  return targets.map((t) => {
    const achieved = ach.get(t.id) ?? { amount: 0, orders: 0, quantity: 0 };
    const progress = computeProgress(t, achieved, today);
    const products = Array.from(productIdsOf(t)).map((id) => productName.get(id) ?? { id, name: "(removed product)", unit: null });
    // Pace of the main goal: amount, else orders, else quantity (money in paise → rupees).
    const paceOf = (goal: number, got: number, whole: boolean) => pace(goal, got, t.startDate, t.endDate, today, whole);
    const pm = t.targetAmount !== null && t.targetAmount !== undefined
      ? { metric: "amount", ...money(paceOf(toPaise(t.targetAmount), toPaise(achieved.amount), false)) }
      : t.targetOrderCount
        ? { metric: "orders", ...paceOf(t.targetOrderCount, achieved.orders, true) }
        : { metric: "quantity", ...paceOf(Math.round(Number(t.targetQuantity || 0) * 1000), Math.round((achieved.quantity ?? 0) * 1000), false), scale: 1000 };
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
      targetQuantity: t.targetQuantity ?? null,
      quantityUnit: t.quantityUnit ?? null,
      scope: t.scope ?? "overall", // overall | product
      productMode: t.productMode ?? null, // each | basket
      products,
      amountBasis: "net_pre_gst", // achieved amount = pre-GST, after line and order discounts
      pace: pm.metric === "quantity" ? scaleQty(pm) : pm,
      description: t.description,
      batchId: t.batchId,
      distribution: t.distribution ?? null, // team target: equal | manager | null (not split)
      parentTarget: t.parentTargetId ? { id: Number(t.parentTargetId), name: parentName.get(Number(t.parentTargetId)) ?? null } : null,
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
    if (/^\d{4}-\d{2}-\d{2}$/.test(period)) return { from: period, to: period };
    if (/^(FY)?\d{4}-H[12]$/.test(period)) { const r = periodRange("half_yearly", period); return { from: r.startDate, to: r.endDate }; }
    if (/^FY\d{4}$/.test(period)) { const r = periodRange("annual", period); return { from: r.startDate, to: r.endDate }; }
    throw new ServiceError("period must look like 2026-12-22, 2026-W51, 2026-12, 2026-Q3, 2026-H1, FY2026 or 2026", 400, { field: "period" });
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
    // Full name too, so "Neha Singh" finds Neha Singh (first and last name are separate columns).
    clauses.push(`(t."name" ILIKE :like OR au."firstName" ILIKE :like OR au."lastName" ILIKE :like OR CONCAT_WS(' ', au."firstName", au."lastName") ILIKE :like OR au."email" ILIKE :like OR au."employeeCode" ILIKE :like)`);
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
  const split = target.assignmentType === "team" && target.distribution ? await splitSummary(caller, target) : null;
  const canHandOff = !(await handOffBlock(caller, target));
  return { ...row, permissions: { ...perms, canHandOff }, split, definition: SALES_DEFINITION };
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
  // ?show=counted | draft (counted orders still in draft) | cancelled (incl. taken off) | all (default: all, as before).
  const show = ["counted", "draft", "cancelled"].includes(String(query.show)) ? String(query.show) : "all";
  const kinds =
    show === "counted" ? `WHERE o."kind" = 'counted'`
    : show === "draft" ? `WHERE o."kind" = 'counted' AND o."status" = 'draft'`
    : show === "cancelled" ? `WHERE o."kind" IN ('cancelled', 'deducted')` : "";
  const [rows, sums]: [any[], any[]] = await Promise.all([
    sequelize.query(
      `SELECT o.*, ou."firstName", ou."lastName", ou."email"
         FROM (${union}) o JOIN "users" ou ON ou."id" = o."userId"
        ${kinds}
        ORDER BY o."eventDate" DESC, o."createdAt" DESC, o."id" DESC
        LIMIT :limit OFFSET :offset`,
      { replacements: { ...replacements, limit, offset: (page - 1) * limit }, type: QueryTypes.SELECT }
    ),
    sequelize.query(`SELECT CASE WHEN o."kind" = 'counted' AND o."status" = 'draft' THEN 'draft' ELSE o."kind" END AS "kind", COUNT(*)::int AS "n", COALESCE(SUM(o."amount"), 0)::float AS "amount" FROM (${union}) o GROUP BY 1`, { replacements, type: QueryTypes.SELECT }),
  ]);
  const r2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;
  const sum = (k: string) => sums.find((x) => x.kind === k) ?? { n: 0, amount: 0 };
  const summary = {
    // counted includes drafts (they count); draft* says how much of it is still in draft orders
    counted: Number(sum("counted").n) + Number(sum("draft").n), countedAmount: r2(Number(sum("counted").amount) + Number(sum("draft").amount)),
    draft: Number(sum("draft").n), draftAmount: r2(sum("draft").amount),
    cancelled: Number(sum("cancelled").n), cancelledAmount: r2(sum("cancelled").amount),
    deducted: Number(sum("deducted").n), deductedAmount: r2(sum("deducted").amount),
  };
  const total = show === "counted" ? summary.counted : show === "draft" ? summary.draft : show === "cancelled" ? summary.cancelled + summary.deducted : summary.counted + summary.cancelled + summary.deducted;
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
    show,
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
  if (target.parentTargetId) {
    return { canEdit: false, canCancel: false, canViewHistory: true, editBlockedReason: "This is a member's share of a team target. It changes with the team target and its split." };
  }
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
  // A manager can't give a target to themselves, but can to their own team (team target, split between the members).
  if (isManager(caller) && type === "employee") allowed.delete(caller.userId);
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

/**
 * 409 DUPLICATE_TARGET if the assignee already has an active target of this
 * period type AND the same product basis (overall, one product, or the same
 * basket) overlapping these dates. Different products never conflict.
 */
const assertNoOverlap = async (type: AssignmentType, id: number, input: TargetInput & { productKey?: string }, companyId: number, transaction: Transaction, exceptId?: number) => {
  const col = type === "team" ? "teamManagerId" : "employeeId";
  const rows: any[] = await sequelize.query(
    `SELECT "id", "name", "startDate", "endDate" FROM "sales_targets"
      WHERE "companyId" = :companyId AND "${col}" = :id AND "status" = 'active' AND "periodType" = :periodType AND "productKey" = :productKey
        AND "startDate" <= :endDate AND "endDate" >= :startDate ${exceptId ? `AND "id" <> :exceptId` : ""}
      LIMIT 1`,
    { replacements: { companyId, id, periodType: input.periodType, productKey: input.productKey ?? "", startDate: input.startDate, endDate: input.endDate, exceptId }, type: QueryTypes.SELECT, transaction }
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

export const SNAPSHOT_FIELDS = ["name", "periodType", "startDate", "endDate", "targetType", "targetAmount", "targetOrderCount", "targetQuantity", "description", "assignmentType", "employeeId", "teamManagerId", "status"] as const;

export const snapshot = (t: any) => Object.fromEntries(SNAPSHOT_FIELDS.map((k) => [k, t[k] ?? null]));

export const addHistory = (targetId: number, action: string, prev: any, next: any, changedBy: number, transaction?: Transaction) =>
  sequelize.query(
    `INSERT INTO "sales_target_history" ("targetId", "action", "previousValue", "newValue", "changedBy") VALUES (:targetId, :action, :prev::jsonb, :next::jsonb, :changedBy)`,
    { replacements: { targetId, action, prev: prev === null ? null : JSON.stringify(prev), next: next === null ? null : JSON.stringify(next), changedBy }, transaction }
  );

/** Hooks filled in by salesTarget.ledger.ts (kept out of here to avoid an import cycle). */
export const afterWrite: {
  recalc: (ids: number[]) => void;
  notify: (kind: "assigned" | "updated", ids: number[], actorId: number) => void;
  handedOff: (targetId: number, actorId: number, members: number, given: { amount: number | null; orders: number | null }) => void;
} = {
  recalc: () => {},
  notify: () => {},
  handedOff: () => {},
};

/** One target to insert: who, which period / goals, which product basis. */
export interface PlannedTarget {
  assignee: Assignee;
  input: TargetInput;
  scope: "overall" | "product";
  productMode: "each" | "basket" | null;
  productIds: number[]; // sorted, unique ([] = overall)
  quantityUnit: string | null;
}

export const productKeyOf = (ids: number[]) => Array.from(new Set(ids.map(Number))).sort((a, b) => a - b).join(",");
/** A target's product ids (empty set = overall). */
export const productIdsOf = (t: TargetRow): Set<number> => new Set(String(t.productKey || "").split(",").filter(Boolean).map(Number));

/**
 * The periods of a create body: one (periodType / period / dates / goals on
 * the body) or several — periods: [{ periodType, period | startDate+endDate,
 * targetAmount?, targetOrderCount?, targetQuantity? }] — each with its own
 * dates and goals; name and description are shared.
 */
export const parsePeriods = (body: any): TargetInput[] => {
  const list = Array.isArray(body?.periods) && body.periods.length ? body.periods : [body];
  if (list.length > 10) throw new ServiceError("At most 10 periods at a time", 400, { field: "periods" });
  const out = list.map((p: any, i: number) => {
    try {
      return parseTargetInput({ name: body?.name, description: body?.description, ...p });
    } catch (e: any) {
      if (list.length > 1 && e?.meta) e.meta = { ...e.meta, periodIndex: i };
      throw e;
    }
  });
  const seen = new Set<string>();
  for (const p of out) {
    const k = `${p.periodType}:${p.startDate}:${p.endDate}`;
    if (seen.has(k)) throw new ServiceError("The same period is listed twice", 400, { field: "periods", code: "DUPLICATE_IN_REQUEST" });
    seen.add(k);
  }
  return out;
};

/** The company's inventory items (products) by id, with unit — only items of this company. */
export const companyProducts = async (companyId: number, ids: number[] | null, search = "", limit = 50) => {
  const params: Record<string, any> = { companyId, limit: Math.min(Math.max(limit, 1), 200) };
  let where = "";
  if (ids) {
    if (!ids.length) return [];
    params.ids = ids;
    where += ` AND s."id" IN (:ids)`;
  }
  if (search) {
    params.search = `%${search.replace(/[%_]/g, "")}%`;
    where += ` AND s."sub_category_name" ILIKE :search`;
  }
  // An item belongs to the company when it (or its category) is owned by one of the company's
  // people (admins, managers, sales people) — the same rule inventory uses for stock.
  params.owners = (await resolveCompanyEmployeeIds(companyId)).allIds;
  if (!params.owners.length) return [];
  const rows: any[] = await sequelize.query(
    `SELECT s."id", s."sub_category_name" AS "name", COALESCE(NULLIF(s."baseUnit", ''), NULLIF(s."unit", '')) AS "unit", s."status",
            s."amount" AS "rate", c."id" AS "categoryId", c."category_name" AS "category"
       FROM "sub_categories" s
       LEFT JOIN "categories" c ON c."id" = s."CategoryId"
      WHERE (s."adminId" IN (:owners) OR c."adminId" IN (:owners)) ${where}
      ORDER BY s."sub_category_name" LIMIT :limit`,
    { replacements: params, type: QueryTypes.SELECT }
  );
  return rows.map((r) => ({ id: Number(r.id), name: r.name, unit: r.unit || null, status: r.status ?? null, rate: r.rate === null ? null : Number(r.rate), category: r.category ?? null, categoryId: r.categoryId ? Number(r.categoryId) : null }));
};

/** scope / productIds / productMode of a create body, checked against the company's products. */
export const parseScope = async (body: any, companyId: number, inputs: TargetInput[]) => {
  const scope = String(body?.scope ?? (Array.isArray(body?.productIds) && body.productIds.length ? "product" : "overall")).toLowerCase();
  if (!["overall", "product"].includes(scope)) throw new ServiceError("scope must be overall or product", 400, { field: "scope" });
  const wantsQuantity = inputs.some((i) => i.targetQuantity !== null && i.targetQuantity !== undefined);
  if (scope === "overall") {
    if (wantsQuantity) throw new ServiceError("A quantity goal needs product-wise targets (units of different products can't be added)", 400, { field: "targetQuantity", code: "QUANTITY_NEEDS_PRODUCTS" });
    return { scope: "overall" as const, productMode: null, groups: [[]] as number[][], units: new Map<number, string | null>() };
  }
  const raw: unknown[] = Array.isArray(body?.productIds) ? body.productIds : [];
  const ids = Array.from(new Set(raw.map((v) => parseId(v, "productIds")))).sort((a, b) => a - b);
  if (!ids.length) throw new ServiceError("Choose at least one product", 400, { field: "productIds" });
  if (ids.length > 100) throw new ServiceError("At most 100 products at a time", 400, { field: "productIds" });
  const found = await companyProducts(companyId, ids, "", 200);
  const missing = ids.filter((id) => !found.some((p) => p.id === id));
  if (missing.length) throw new ServiceError("Some products aren't in your company's inventory", 400, { field: "productIds", code: "UNKNOWN_PRODUCT", productIds: missing });
  const productMode = String(body?.productMode ?? "each").toLowerCase();
  if (!["each", "basket"].includes(productMode)) throw new ServiceError("productMode must be each or basket", 400, { field: "productMode" });
  const units = new Map(found.map((p) => [p.id, p.unit]));
  const groups = productMode === "each" ? ids.map((id) => [id]) : [ids];
  if (wantsQuantity) {
    for (const g of groups) {
      const u = new Set(g.map((id) => String(units.get(id) || "").toLowerCase()));
      if (u.size > 1) throw new ServiceError("A quantity goal can only combine products with the same unit", 400, { field: "targetQuantity", code: "INCOMPATIBLE_UNITS" });
    }
  }
  return { scope: "product" as const, productMode: productMode as "each" | "basket", groups, units };
};

/** Only people marked as sales-eligible get personal targets / incentives (NULL = employee or manager). */
export const ELIGIBLE_SQL = `COALESCE(u."isSalesEligible", u."role" IN ('employee', 'manager'))`;
const assertEligible = async (assignees: Assignee[]) => {
  const ids = assignees.filter((a) => a.type === "employee").map((a) => a.id);
  if (!ids.length) return;
  const rows: any[] = await sequelize.query(`SELECT u."id" FROM "users" u WHERE u."id" IN (:ids) AND NOT ${ELIGIBLE_SQL}`, { replacements: { ids }, type: QueryTypes.SELECT });
  if (rows.length) throw new ServiceError("Some people aren't marked for sales targets", 400, { code: "NOT_SALES_ELIGIBLE", field: "employeeIds", userIds: rows.map((r) => Number(r.id)) });
};

/** Plans every target of a create body (periods × product groups × assignees). */
export const planTargets = async (caller: Caller, body: any) => {
  const companyId = companyOf(caller);
  const inputs = parsePeriods(body);
  const scopeInfo = await parseScope(body, companyId, inputs);
  const assignees = await resolveAssignees(caller, body);
  await assertEligible(assignees);
  const plans: PlannedTarget[] = [];
  for (const input of inputs) {
    for (const g of scopeInfo.groups) {
      for (const a of assignees) {
        plans.push({
          assignee: a, input, scope: scopeInfo.scope, productMode: scopeInfo.productMode, productIds: g,
          quantityUnit: g.length && input.targetQuantity ? scopeInfo.units.get(g[0]) ?? null : null,
        });
      }
    }
  }
  return { companyId, plans, assignees, scope: scopeInfo };
};

/** Inserts one planned target (+ products, history), checking duplicates under the assignee lock. */
export const insertPlanned = async (caller: Caller, companyId: number, p: PlannedTarget, batchId: string | null, distribution: string | null, transaction: Transaction): Promise<TargetRow> => {
  const productKey = productKeyOf(p.productIds);
  await lockAssignee(p.assignee.type, p.assignee.id, transaction);
  await assertNoOverlap(p.assignee.type, p.assignee.id, { ...p.input, productKey } as any, companyId, transaction);
  const [row]: any = await sequelize.query(
    `INSERT INTO "sales_targets" ("companyId", "name", "targetType", "periodType", "startDate", "endDate", "assignmentType", "employeeId", "teamManagerId",
                                  "targetAmount", "targetOrderCount", "targetQuantity", "quantityUnit", "scope", "productMode", "productKey",
                                  "description", "status", "batchId", "createdBy", "distribution")
     VALUES (:companyId, :name, :targetType, :periodType, :startDate, :endDate, :assignmentType, :employeeId, :teamManagerId,
             :targetAmount, :targetOrderCount, :targetQuantity, :quantityUnit, :scope, :productMode, :productKey,
             :description, 'active', :batchId, :createdBy, :distribution)
     RETURNING *`,
    {
      replacements: {
        companyId, ...p.input, targetQuantity: p.input.targetQuantity ?? null, quantityUnit: p.quantityUnit,
        scope: p.scope, productMode: p.productMode, productKey,
        assignmentType: p.assignee.type,
        employeeId: p.assignee.type === "employee" ? p.assignee.id : null,
        teamManagerId: p.assignee.type === "team" ? p.assignee.id : null,
        batchId, createdBy: caller.userId, distribution,
      },
      type: QueryTypes.SELECT, transaction,
    }
  );
  const t = normalizeRow(row);
  if (p.productIds.length) {
    await sequelize.query(`INSERT INTO "sales_target_products" ("targetId", "productId") SELECT :id, unnest(ARRAY[:pids]::int[])`, { replacements: { id: t.id, pids: p.productIds }, transaction });
  }
  await addHistory(t.id, "CREATED", null, { ...snapshot(t), scope: t.scope, productIds: p.productIds, targetQuantity: t.targetQuantity }, caller.userId, transaction);
  return t;
};

/**
 * POST /sales-targets — one target per employee (multi-select) or one team
 * target; per period (periods[]) and per product (productMode each) or one
 * basket. All or nothing.
 */
export const createTargets = async (caller: Caller, body: any) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't create targets", 403);
  if (!(await can(caller, "create"))) throw new ServiceError("You don't have 'sales-target:create' permission", 403);
  const { companyId, plans, assignees, scope } = await planTargets(caller, body);
  const distribution = parseDistribution(body, assignees[0].type);
  if (distribution && scope.scope === "product") throw new ServiceError("A product-wise team target can't be split yet; set the members' product targets instead", 400, { field: "distribution" });
  const batchId = plans.length > 1 ? crypto.randomUUID() : null;
  const shares: SplitChange = { created: [], updated: [], cancelled: [] };

  const ids = await sequelize.transaction(async (transaction) => {
    const created: number[] = [];
    // Lock in a fixed order (assignee id) so concurrent requests can't deadlock.
    for (const p of [...plans].sort((x, y) => x.assignee.id - y.assignee.id)) {
      const t = await insertPlanned(caller, companyId, p, batchId, distribution, transaction);
      created.push(t.id);
      if (distribution) {
        // Both ways need someone to split it between; "equal" splits it now.
        if (!(await splitMembers(t.teamManagerId!, companyId, transaction)).length) {
          throw new ServiceError("This team has no active members to split the target between", 400, { code: "EMPTY_TEAM", field: "teamManagerId" });
        }
        if (distribution === "equal") mergeChange(shares, await syncEqualSplit(t, caller.userId, transaction));
      }
    }
    return created;
  });

  afterWrite.recalc([...ids, ...shares.created]);
  afterWrite.notify("assigned", [...ids, ...shares.created], caller.userId);
  const rows: any[] = await sequelize.query(`${SELECT_T} WHERE t."id" IN (:ids) ORDER BY t."id"`, { replacements: { ids }, type: QueryTypes.SELECT });
  return { created: ids.length, batchId, targets: await serialize(rows.map(normalizeRow)) };
};

/** PATCH /sales-targets/:id — edit (before or during the period) or cancel (status: "cancelled"). Every change is audited. */
export const updateTarget = async (caller: Caller, id: number, body: any) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't edit targets", 403);
  if (!(await can(caller, "update"))) throw new ServiceError("You don't have 'sales-target:update' permission", 403);
  const companyId = companyOf(caller);
  const allowedKeys = new Set(["name", "periodType", "period", "startDate", "endDate", "targetAmount", "targetOrderCount", "targetQuantity", "description", "status", "employeeId", "teamManagerId", "teamId"]);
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
      return { kind: "cancelled" as const, reassigned: false, shares: await applyShares(current, new Map(), caller.userId, transaction) };
    }
    if (body?.status !== undefined && String(body.status).toLowerCase() !== "active") throw new ServiceError("status can only be set to cancelled", 400, { field: "status" });
    if (!rights.canEdit) throw new ServiceError(rights.editBlockedReason || "This target can't be edited", 400, { code: "TARGET_ENDED" });

    const input = parseTargetInput(body, current as any);
    // Products can't change on an existing target (cancel and create a new one); quantity needs products.
    if (current.scope !== "product" && input.targetQuantity) throw new ServiceError("A quantity goal needs product-wise targets", 400, { field: "targetQuantity", code: "QUANTITY_NEEDS_PRODUCTS" });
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
    await assertNoOverlap(assigneeType, assigneeId, { ...input, productKey: current.productKey }, companyId, transaction, id);

    const next = {
      ...current, ...input,
      employeeId: assigneeType === "employee" ? assigneeId : null,
      teamManagerId: assigneeType === "team" ? assigneeId : null,
    };
    const before = snapshot(current);
    const after = snapshot(next);
    const changed = SNAPSHOT_FIELDS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (!changed.length) return { kind: "unchanged" as const, reassigned: false, shares: emptyChange() };

    await sequelize.query(
      `UPDATE "sales_targets" SET "name" = :name, "periodType" = :periodType, "startDate" = :startDate, "endDate" = :endDate, "targetType" = :targetType,
              "targetAmount" = :targetAmount, "targetOrderCount" = :targetOrderCount, "targetQuantity" = :targetQuantity, "description" = :description,
              "employeeId" = :employeeId, "teamManagerId" = :teamManagerId, "updatedBy" = :by, "updatedAt" = NOW()
        WHERE "id" = :id`,
      { replacements: { ...input, targetQuantity: input.targetQuantity ?? null, employeeId: next.employeeId, teamManagerId: next.teamManagerId, by: caller.userId, id }, transaction }
    );
    const pick = (o: any, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]));
    const periodKeys = ["periodType", "startDate", "endDate"];
    const assignKeys = ["employeeId", "teamManagerId"];
    const otherKeys = changed.filter((k) => !periodKeys.includes(k) && !assignKeys.includes(k));
    if (changed.some((k) => assignKeys.includes(k))) await addHistory(id, "REASSIGNED", pick(before, assignKeys), pick(after, assignKeys), caller.userId, transaction);
    if (changed.some((k) => periodKeys.includes(k))) await addHistory(id, "PERIOD_CHANGED", pick(before, periodKeys), pick(after, periodKeys), caller.userId, transaction);
    if (otherKeys.length) await addHistory(id, "UPDATED", pick(before, otherKeys), pick(after, otherKeys), caller.userId, transaction);
    const shares = await syncSplitAfterEdit(current, normalizeRow({ ...next, id }), caller.userId, transaction);
    return { kind: "updated" as const, reassigned: changed.some((k) => assignKeys.includes(k)), shares };
  });

  if (result.kind !== "unchanged") {
    const { created, updated, cancelled } = result.shares;
    afterWrite.recalc([id, ...created, ...updated, ...cancelled]);
    if (result.kind === "updated") {
      afterWrite.notify(result.reassigned ? "assigned" : "updated", [id], caller.userId);
      afterWrite.notify("assigned", created, caller.userId);
      afterWrite.notify("updated", updated, caller.userId);
    }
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
  const self = isManager(caller) ? (await userMap([caller.userId])).get(caller.userId) : null;
  if (self) managers.unshift(self); // a manager's own team comes first
  const teamSizes = await Promise.all(managers.map(async (m) => (await teamMembers(Number(m.id), companyOf(caller))).length - 1));
  return {
    employees: sorted.map((u) => person(u)),
    teams: managers.map((m, i) => ({
      managerId: Number(m.id),
      label: self && Number(m.id) === caller.userId ? "My team" : `${fullName(m)}'s team`,
      own: !!self && Number(m.id) === caller.userId,
      manager: person(m), members: teamSizes[i],
    })),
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
  const choice = (periodType: "daily" | "weekly" | "monthly" | "quarterly" | "half_yearly" | "annual" | "yearly", key: string, name: string) => {
    const r = periodRange(periodType, key);
    return { periodType, period: key, name, label: periodLabelOf(periodType, r.startDate, r.endDate), from: r.startDate, to: r.endDate };
  };
  const thisQ = fyQuarterKey(today);
  const prevQ = fyQuarterKey(shiftDays(periodRange("quarterly", thisQ).startDate, -1));
  return {
    periodTypes: [
      { value: "daily", label: "Daily" }, { value: "weekly", label: "Weekly" }, { value: "monthly", label: "Monthly" }, { value: "quarterly", label: "Quarterly (FY)" },
      { value: "half_yearly", label: "Half-yearly (FY)" }, { value: "annual", label: "Annual (FY Apr–Mar)" },
      { value: "yearly", label: "Yearly (calendar, legacy)" }, { value: "custom", label: "Custom" },
    ],
    periods: [
      choice("daily", today, "Today"),
      choice("weekly", isoWeekKey(today), "This week"),
      choice("weekly", isoWeekKey(shiftDays(today, -7)), "Last week"),
      choice("monthly", today.slice(0, 7), "This month"),
      choice("monthly", prevMonth, "Last month"),
      choice("quarterly", thisQ, "This quarter"),
      choice("quarterly", prevQ, "Last quarter"),
      choice("half_yearly", fyHalfKey(today), "This half-year"),
      choice("annual", fyKey(today), "This financial year"),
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
/** withTeams: also the team targets the person leads (a manager's own targets include their team's). */
const personalView = async (userId: number, companyId: number, query: any = {}, withTeams = false) => {
  const today = istToday();
  const rows: any[] = await sequelize.query(
    `${SELECT_T} WHERE t."companyId" = :companyId AND (t."employeeId" = :userId${withTeams ? ` OR t."teamManagerId" = :userId` : ""}) AND t."status" = 'active' ORDER BY t."startDate" DESC, t."id" DESC LIMIT 500`,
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
      `SELECT q."id", q."quotationNumber", q."customerName", q."status"::text AS "status", (q."createdAt" AT TIME ZONE 'Asia/Kolkata')::date AS "orderDate", ${orderValueSql("q")}::float AS "amount",
              COALESCE(q."quotation"->>'leadId', q."quotation"->'quotation'->>'leadId') AS "leadId"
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
    recentOrders: recent.map((r) => ({ id: Number(r.id), number: r.quotationNumber, customerName: r.customerName, status: r.status, orderDate: asDay(r.orderDate), amount: Math.round((Number(r.amount) || 0) * 100) / 100, leadId: r.leadId ? Number(r.leadId) : null })),
    definition: SALES_DEFINITION,
  };
};

/** GET /sales-targets/mine — the caller's own targets (employee app "My Sales Target"; also a manager's own). */
export const getMine = async (caller: Caller, query: any) => {
  const view = await personalView(caller.userId, companyOf(caller), query, isManager(caller));
  return isEmployee(caller) ? { ...view, ...(await mineExtras(caller.userId, companyOf(caller), view)) } : view;
};

/**
 * Employee-only additions to My Sales Target (nothing existing changes; the
 * manager's own page and the admin employee page don't get them):
 *  mainTargetId  the running monthly target, else the longest running one
 *  justStartedIds running targets on their first day (shown "Just started", display only)
 *  targetFacts   per running / upcoming target: draft share + last order day
 *  trend         own sales per bucket with zero buckets and the main target's pace
 *                (day = this month, week = last 12 weeks, month = last 12 months)
 *  recentOrders  + targetId: the target the order is credited to (monthly first)
 */
const mineExtras = async (userId: number, companyId: number, view: Awaited<ReturnType<typeof personalView>>) => {
  const today = istToday();
  const { orderFactsOf } = await import("./salesTarget.orderFacts");
  const main = pickMainTarget(view.currentTargets);
  const ids = [...view.currentTargets, ...view.upcoming].map((t) => t.id);
  const bucket = view.performance.group;
  const win = trendWindow(bucket, today);
  const [facts, points] = await Promise.all([
    loadTargets(ids).then((raw) => orderFactsOf(raw)),
    salesSeries([userId], companyId, win.from, win.to, bucket),
  ]);
  const own = [...view.currentTargets, ...view.history];
  return {
    mainTargetId: main?.id ?? null,
    justStartedIds: view.currentTargets.filter((t) => isJustStarted(t, today)).map((t) => t.id),
    targetFacts: Object.fromEntries(ids.map((id) => [id, facts.get(id) ?? null])),
    trend: { group: bucket, from: win.from, to: win.to, today, mainTargetId: main?.id ?? null, points: fillTrend(points, win.from, win.to, bucket, today, main) },
    recentOrders: view.recentOrders.map((o) => ({ ...o, targetId: targetForDay(own, o.orderDate)?.id ?? null })),
  };
};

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

// ── Team split ───────────────────────────────────────────────────────────
//
// A team target can be split between the team's members (spec: "admin gives
// a team target: split it equally, or the team's manager decides who does
// how much"). distribution on the team target:
//   equal    every member gets an equal share as soon as it is set; edits of
//            the team target re-split it (new members included).
//   manager  the team's manager (or an admin) enters each member's share;
//            the shares may add up to the whole team target (full split) or
//            to less (partial split: the rest stays with the team, unassigned);
//            never to more.
// A share is an ordinary employee target (parentTargetId = the team target),
// so it shows in the member's targets, counts their own sale orders, and is
// checked for overlaps like any other. Shares can't be edited one by one:
// they follow the team target (cancel → cancelled, new dates → moved).
// Members = active employees and managers reporting to the team's manager
// (the manager owns the team target itself).

export interface SplitChange { created: number[]; updated: number[]; cancelled: number[] }
const emptyChange = (): SplitChange => ({ created: [], updated: [], cancelled: [] });
const mergeChange = (a: SplitChange, b: SplitChange) => { a.created.push(...b.created); a.updated.push(...b.updated); a.cancelled.push(...b.cancelled); };
interface Share { targetAmount: number | null; targetOrderCount: number | null }

export const DISTRIBUTIONS = ["equal", "manager"] as const;

const parseDistribution = (body: any, type: AssignmentType): string | null => {
  const raw = body?.distribution;
  if (raw === undefined || raw === null || raw === "" || raw === "none") return null;
  if (type !== "team") throw new ServiceError("A split is only for a team target", 400, { field: "distribution" });
  const v = String(raw).toLowerCase();
  if (!(DISTRIBUTIONS as readonly string[]).includes(v)) throw new ServiceError("distribution must be equal or manager", 400, { field: "distribution" });
  return v;
};

/** Who a team target is split between: active employees / managers below the team's manager. */
export const splitMembers = async (managerId: number, companyId: number, transaction?: Transaction) => {
  const ids = (await teamMembers(managerId, companyId)).filter((id) => id !== managerId);
  if (!ids.length) return [] as { id: number; name: string; role: string }[];
  const rows: any[] = await sequelize.query(
    `SELECT "id", "firstName", "lastName", "email", "role" FROM "users" WHERE "id" IN (:ids) AND "status" = 'active' AND "role" IN ('employee', 'manager') ORDER BY "id"`,
    { replacements: { ids }, type: QueryTypes.SELECT, transaction }
  );
  return rows.map((r) => ({ id: Number(r.id), name: fullName(r), role: String(r.role) }));
};

/** n equal shares; the paise / orders left over go one each to the first members. */
export const equalShares = (parent: Pick<TargetRow, "targetAmount" | "targetOrderCount">, n: number): Share[] => {
  const paise = parent.targetAmount === null ? null : Math.round(parent.targetAmount * 100);
  const orders = parent.targetOrderCount;
  return Array.from({ length: n }, (_, i) => ({
    targetAmount: paise === null ? null : (Math.floor(paise / n) + (i < paise % n ? 1 : 0)) / 100,
    targetOrderCount: orders === null ? null : Math.floor(orders / n) + (i < orders % n ? 1 : 0),
  }));
};

const sharesOf = async (parentId: number, transaction?: Transaction): Promise<TargetRow[]> => {
  const rows: any[] = await sequelize.query(`${SELECT_T} WHERE t."parentTargetId" = :parentId AND t."status" = 'active' ORDER BY t."employeeId"`, {
    replacements: { parentId }, type: QueryTypes.SELECT, transaction,
  });
  return rows.map(normalizeRow);
};

const shareType = (s: Share) => (s.targetAmount !== null && s.targetOrderCount !== null ? "both" : s.targetAmount !== null ? "amount" : "orders");

/**
 * Makes the team target's active shares exactly \`shares\` (member → share):
 * creates the missing ones, updates the changed ones (amounts, name, dates),
 * cancels the rest. Every change is audited on the share.
 */
const applyShares = async (parent: TargetRow, wanted: Map<number, Share>, actorId: number, transaction: Transaction): Promise<SplitChange> => {
  // A goal of 0 in a share is no goal (null), and a share with nothing left is no share:
  // e.g. 5 orders split equally between 42 members → 5 shares of 1 order, not 37 targets of 0.
  const shares = new Map<number, Share>();
  for (const [memberId, w] of wanted) {
    const share = {
      targetAmount: w.targetAmount !== null && w.targetAmount > 0 ? w.targetAmount : null,
      targetOrderCount: w.targetOrderCount !== null && w.targetOrderCount > 0 ? w.targetOrderCount : null,
    };
    if (share.targetAmount !== null || share.targetOrderCount !== null) shares.set(memberId, share);
  }
  const out = emptyChange();
  const current = await sharesOf(parent.id, transaction);
  const byMember = new Map(current.map((c) => [c.employeeId!, c]));
  for (const c of current) {
    if (shares.has(c.employeeId!) && parent.status === "active") continue;
    await sequelize.query(`UPDATE "sales_targets" SET "status" = 'cancelled', "updatedBy" = :by, "updatedAt" = NOW() WHERE "id" = :id`, { replacements: { id: c.id, by: actorId }, transaction });
    await addHistory(c.id, "CANCELLED", snapshot(c), { ...snapshot(c), status: "cancelled" }, actorId, transaction);
    out.cancelled.push(c.id);
  }
  if (parent.status !== "active") return out;

  const names = await userMap(Array.from(shares.keys()));
  for (const [memberId, share] of Array.from(shares.entries()).sort((a, b) => a[0] - b[0])) {
    const input: any = {
      name: parent.name, periodType: parent.periodType, startDate: parent.startDate, endDate: parent.endDate,
      targetType: shareType(share), targetAmount: share.targetAmount, targetOrderCount: share.targetOrderCount, description: parent.description ?? null,
    };
    const existing = byMember.get(memberId);
    await lockAssignee("employee", memberId, transaction);
    try {
      await assertNoOverlap("employee", memberId, input, parent.companyId, transaction, existing?.id);
    } catch (e: any) {
      if (e?.meta?.code !== "DUPLICATE_TARGET") throw e;
      throw new ServiceError(
        `${fullName(names.get(memberId))} already has an active ${parent.periodType} target in these dates. Cancel it first, or leave them out of the split.`,
        409, { ...e.meta, code: "MEMBER_HAS_TARGET", memberId }
      );
    }
    if (existing) {
      const before = snapshot(existing);
      const after = snapshot({ ...existing, ...input });
      const changed = SNAPSHOT_FIELDS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      if (!changed.length) continue;
      await sequelize.query(
        `UPDATE "sales_targets" SET "name" = :name, "periodType" = :periodType, "startDate" = :startDate, "endDate" = :endDate, "targetType" = :targetType,
                "targetAmount" = :targetAmount, "targetOrderCount" = :targetOrderCount, "description" = :description, "updatedBy" = :by, "updatedAt" = NOW()
          WHERE "id" = :id`,
        { replacements: { ...input, by: actorId, id: existing.id }, transaction }
      );
      const pick = (o: any) => Object.fromEntries(changed.map((k) => [k, o[k]]));
      await addHistory(existing.id, "UPDATED", pick(before), pick(after), actorId, transaction);
      out.updated.push(existing.id);
    } else {
      const [row]: any = await sequelize.query(
        `INSERT INTO "sales_targets" ("companyId", "name", "targetType", "periodType", "startDate", "endDate", "assignmentType", "employeeId", "teamManagerId",
                                      "targetAmount", "targetOrderCount", "description", "status", "createdBy", "parentTargetId")
         VALUES (:companyId, :name, :targetType, :periodType, :startDate, :endDate, 'employee', :memberId, NULL,
                 :targetAmount, :targetOrderCount, :description, 'active', :createdBy, :parentId)
         RETURNING *`,
        { replacements: { companyId: parent.companyId, ...input, memberId, createdBy: actorId, parentId: parent.id }, type: QueryTypes.SELECT, transaction }
      );
      const t = normalizeRow(row);
      await addHistory(t.id, "CREATED", null, { ...snapshot(t), parentTargetId: parent.id }, actorId, transaction);
      out.created.push(t.id);
    }
  }
  return out;
};

/** "equal": one equal share per current member. */
const syncEqualSplit = async (parent: TargetRow, actorId: number, transaction: Transaction): Promise<SplitChange> => {
  const members = await splitMembers(parent.teamManagerId!, parent.companyId, transaction);
  if (!members.length) throw new ServiceError("This team has no active members to split the target between", 400, { code: "EMPTY_TEAM", field: "teamManagerId" });
  const shares = equalShares(parent, members.length);
  return applyShares(parent, new Map(members.map((m, i) => [m.id, shares[i]])), actorId, transaction);
};

/** After the team target was edited: re-split (equal), or move the manager's shares to the new dates / name. */
const syncSplitAfterEdit = async (before: TargetRow, after: TargetRow, actorId: number, transaction: Transaction): Promise<SplitChange> => {
  if (after.assignmentType !== "team" || !after.distribution) return emptyChange();
  if (before.teamManagerId !== after.teamManagerId) {
    // Another team: the old team's shares go; "equal" splits for the new team, "manager" waits for its manager.
    const out = await applyShares(after, new Map(), actorId, transaction);
    if (after.distribution === "equal") mergeChange(out, await syncEqualSplit(after, actorId, transaction));
    return out;
  }
  if (after.distribution === "equal") return syncEqualSplit(after, actorId, transaction);
  const keep = new Map<number, Share>();
  for (const s of await sharesOf(after.id, transaction)) {
    const share = {
      targetAmount: after.targetAmount === null ? null : s.targetAmount ?? 0,
      targetOrderCount: after.targetOrderCount === null ? null : s.targetOrderCount ?? 0,
    };
    if ((share.targetAmount ?? 0) > 0 || (share.targetOrderCount ?? 0) > 0) keep.set(s.employeeId!, share);
  }
  return applyShares(after, keep, actorId, transaction);
};

/** Can the caller set the shares of this team target ("manager" split)? The team's manager, the manager who set it, or an admin with update. */
const canSplit = async (caller: Caller, t: TargetRow) => {
  if (t.distribution !== "manager" || t.status !== "active" || t.endDate < istToday()) return false;
  if (isAdmin(caller)) return can(caller, "update");
  if (isManager(caller)) return t.teamManagerId === caller.userId || t.createdBy === caller.userId;
  return false;
};

/** The split as shown on the team target: every member with their share and progress. */
const splitSummary = async (caller: Caller, parent: TargetRow) => {
  const [shares, members] = await Promise.all([sharesOf(parent.id), splitMembers(parent.teamManagerId!, parent.companyId)]);
  const rows = await serialize(shares);
  const byMember = new Map(rows.map((r: any) => [r.employee?.id, r]));
  const people = [...members.map((m) => ({ ...m, inTeam: true }))];
  rows.forEach((r: any) => { if (r.employee && !members.some((m) => m.id === r.employee.id)) people.push({ id: r.employee.id, name: r.employee.name, role: r.employee.role, inTeam: false }); });
  const sum = (k: "targetAmount" | "targetOrderCount") => shares.reduce((a, s) => a + (s[k] ?? 0), 0);
  const allocatedAmount = Math.round(sum("targetAmount") * 100) / 100;
  const allocatedOrders = sum("targetOrderCount");
  // balanced = fully split. A partial split (less given out, nothing over) is allowed too.
  const balanced =
    (parent.targetAmount === null || Math.round(allocatedAmount * 100) === Math.round(parent.targetAmount * 100)) &&
    (parent.targetOrderCount === null || allocatedOrders === parent.targetOrderCount);
  const overAllocated =
    (parent.targetAmount !== null && Math.round(allocatedAmount * 100) > Math.round(parent.targetAmount * 100)) ||
    (parent.targetOrderCount !== null && allocatedOrders > parent.targetOrderCount);
  return {
    distribution: parent.distribution,
    canSplit: await canSplit(caller, parent),
    balanced,
    splitState: shares.length === 0 ? "none" : balanced ? "full" : overAllocated ? "over" : "partial",
    targetAmount: parent.targetAmount,
    targetOrderCount: parent.targetOrderCount,
    allocatedAmount: parent.targetAmount === null ? null : allocatedAmount,
    allocatedOrders: parent.targetOrderCount === null ? null : allocatedOrders,
    remainingAmount: parent.targetAmount === null ? null : Math.round((parent.targetAmount - allocatedAmount) * 100) / 100,
    remainingOrders: parent.targetOrderCount === null ? null : parent.targetOrderCount - allocatedOrders,
    members: people.map((p) => {
      const r: any = byMember.get(p.id);
      return {
        user: { id: p.id, name: p.name, role: p.role },
        inTeam: p.inTeam,
        share: r
          ? {
              targetId: r.id, targetAmount: r.targetAmount, targetOrderCount: r.targetOrderCount,
              achievedAmount: r.achievedAmount, achievedOrders: r.achievedOrders, progressPercent: r.progressPercent,
              progressStatus: r.progressStatus, statusLabel: r.statusLabel,
            }
          : null,
      };
    }),
  };
};

const shareValue = (v: unknown, label: string, whole: boolean): number => {
  const n = v === undefined || v === null || v === "" ? 0 : Number(v);
  if (!Number.isFinite(n) || n < 0 || (whole && !Number.isInteger(n))) throw new ServiceError(`${label} must be ${whole ? "a whole number" : "a number"} of 0 or more`, 400, { field: "allocations" });
  return whole ? n : Math.round(n * 100) / 100;
};

/** PUT /sales-targets/:id/split — the manager sets each member's share. Body: { allocations: [{ employeeId, targetAmount?, targetOrderCount? }] } */
export const saveSplit = async (caller: Caller, id: number, body: any) => {
  const change = await sequelize.transaction(async (transaction) => {
    const parent = await findVisibleTarget(caller, id, transaction, true);
    if (parent.assignmentType !== "team" || parent.distribution !== "manager") throw new ServiceError("This target isn't split by the team's manager", 400, { code: "NOT_MANAGER_SPLIT" });
    if (parent.status !== "active") throw new ServiceError("This target is cancelled", 400);
    if (parent.endDate < istToday()) throw new ServiceError("The target period has ended", 400, { code: "TARGET_ENDED" });
    if (!(await canSplit(caller, parent))) throw new ServiceError("Only the team's manager can split this target", 403);
    const list = body?.allocations;
    if (!Array.isArray(list)) throw new ServiceError("allocations must be a list", 400, { field: "allocations" });

    const members = await splitMembers(parent.teamManagerId!, parent.companyId, transaction);
    const inTeam = new Map(members.map((m) => [m.id, m]));
    const shares = new Map<number, Share>();
    for (const a of list) {
      const memberId = parseId(a?.employeeId, "employeeId");
      if (!inTeam.has(memberId)) throw new ServiceError("A share can only go to an active member of this team", 400, { code: "NOT_IN_TEAM", memberId });
      if (shares.has(memberId)) throw new ServiceError("Each member can appear only once", 400, { code: "DUPLICATE_MEMBER", memberId });
      const share = {
        targetAmount: parent.targetAmount === null ? null : shareValue(a?.targetAmount, "Amount", false),
        targetOrderCount: parent.targetOrderCount === null ? null : shareValue(a?.targetOrderCount, "Orders", true),
      };
      if ((share.targetAmount ?? 0) > 0 || (share.targetOrderCount ?? 0) > 0) shares.set(memberId, share);
    }
    const all = Array.from(shares.values());
    const paise = all.reduce((s, x) => s + Math.round((x.targetAmount ?? 0) * 100), 0);
    const orders = all.reduce((s, x) => s + (x.targetOrderCount ?? 0), 0);
    const rupees = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    // Full or partial split are both fine; only more than the team target is refused.
    if (parent.targetAmount !== null && paise > Math.round(parent.targetAmount * 100)) {
      throw new ServiceError(`The shares add up to ${rupees(paise)}, more than the team target of ${rupees(Math.round(parent.targetAmount * 100))}`, 400, { code: "SPLIT_OVER_TARGET", field: "allocations" });
    }
    if (parent.targetOrderCount !== null && orders > parent.targetOrderCount) {
      throw new ServiceError(`The shares add up to ${orders} orders, more than the team target of ${parent.targetOrderCount}`, 400, { code: "SPLIT_OVER_TARGET", field: "allocations" });
    }
    const out = await applyShares(parent, shares, caller.userId, transaction);
    await addHistory(parent.id, "SPLIT", null, { shares: Array.from(shares.entries()).map(([employeeId, s]) => ({ employeeId, ...s })) }, caller.userId, transaction);
    return out;
  });
  afterWrite.recalc([...change.created, ...change.updated, ...change.cancelled]);
  afterWrite.notify("assigned", change.created, caller.userId);
  afterWrite.notify("updated", change.updated, caller.userId);
  return { ...(await getTargetDetails(caller, id)), change };
};

// ── Give part of my target to my team ("hand-off") ─────────────────────────
// A manager can pass part of their OWN personal target to members of their
// team: each chosen member gets a new personal target for the same period
// (their own orders count on it, like any target), and the manager's target
// goes down by the same amount / orders. The total stays the same — the work
// moves, it isn't removed. The manager always keeps part of it (a target
// can't become 0). Allowed while the target runs, on an overall (not
// product-wise) target. The member must not already have an active target of
// the same period type in those dates (one target per period type, as
// always). Audited on the manager's target (HANDED_OFF); whoever set the
// target (usually the admin) is notified, and each member gets "New target".

const HANDOFF_SCOPE_MSG = "Only the manager whose own target it is can give part of it to their team";

/** Why a hand-off isn't possible on this target, or null. */
const handOffBlock = async (caller: Caller, t: TargetRow): Promise<string | null> => {
  if (!isManager(caller) || t.assignmentType !== "employee" || t.employeeId !== caller.userId) return HANDOFF_SCOPE_MSG;
  if (t.parentTargetId) return "This is a share of a team target; it follows the team target";
  if (t.status !== "active") return "This target is cancelled";
  if (t.endDate < istToday()) return "The target period has ended";
  if (t.scope === "product") return "Product-wise targets can't be given to the team yet";
  if (t.targetAmount === null && t.targetOrderCount === null) return "This target has no amount or order goal to give";
  if (!(await can(caller, "create"))) return "You don't have 'sales-target:create' permission";
  return null;
};

/** The team members a part could go to, each with the target that would block it (same period type, overlapping dates). */
const handOffMembers = async (caller: Caller, t: TargetRow) => {
  const companyId = companyOf(caller);
  const ids = (await peopleInScope(caller)).filter((id) => id !== caller.userId);
  if (!ids.length) return [];
  const users: any[] = await sequelize.query(
    `SELECT u."id", u."firstName", u."lastName", u."email", u."role", u."employeeCode" AS "code"
       FROM "users" u WHERE u."id" IN (:ids) AND u."status" = 'active' AND u."role" IN ('employee', 'manager') AND ${ELIGIBLE_SQL}
      ORDER BY u."firstName", u."lastName"`,
    { replacements: { ids }, type: QueryTypes.SELECT }
  );
  if (!users.length) return [];
  const busy: any[] = await sequelize.query(
    `SELECT DISTINCT ON ("employeeId") "employeeId", "id", "name" FROM "sales_targets"
      WHERE "companyId" = :companyId AND "employeeId" IN (:ids) AND "status" = 'active' AND "periodType" = :periodType AND "productKey" = ''
        AND "startDate" <= :endDate AND "endDate" >= :startDate
      ORDER BY "employeeId", "id"`,
    { replacements: { companyId, ids: users.map((u) => u.id), periodType: t.periodType, startDate: t.startDate, endDate: t.endDate }, type: QueryTypes.SELECT }
  );
  const byUser = new Map(busy.map((b) => [Number(b.employeeId), { id: Number(b.id), name: b.name }]));
  return users.map((u) => ({
    user: { id: Number(u.id), name: fullName(u), email: u.email, role: u.role, employeeCode: u.code ?? null },
    existingTarget: byUser.get(Number(u.id)) ?? null,
  }));
};

/** GET /sales-targets/:id/hand-off — can I give part of this target, how much at most, and to whom. */
export const getHandOff = async (caller: Caller, id: number) => {
  const t = await findVisibleTarget(caller, id);
  const blocked = await handOffBlock(caller, t);
  return {
    canHandOff: !blocked,
    reason: blocked,
    targetAmount: t.targetAmount,
    targetOrderCount: t.targetOrderCount,
    // You keep at least ₹0.01 / 1 order of each goal the target has.
    maxAmount: t.targetAmount === null ? null : Math.max(0, Math.round(t.targetAmount * 100 - 1) / 100),
    maxOrders: t.targetOrderCount === null ? null : Math.max(0, t.targetOrderCount - 1),
    members: blocked ? [] : await handOffMembers(caller, t),
  };
};

/**
 * POST /sales-targets/:id/hand-off
 * { allocations: [{ employeeId, targetAmount?, targetOrderCount? }], note? }
 */
export const handOffTarget = async (caller: Caller, id: number, body: any) => {
  const list: any[] = Array.isArray(body?.allocations) ? body.allocations : [];
  if (!list.length) throw new ServiceError("Choose at least one team member and how much they take", 400, { field: "allocations" });
  if (list.length > 200) throw new ServiceError("At most 200 members at a time", 400, { field: "allocations" });
  const note = body?.note == null ? null : String(body.note).trim().slice(0, 500) || null;

  const result = await sequelize.transaction(async (transaction) => {
    const source = await findVisibleTarget(caller, id, transaction, true);
    const blocked = await handOffBlock(caller, source);
    if (blocked) throw new ServiceError(blocked, blocked === HANDOFF_SCOPE_MSG ? 403 : 400, { code: "HANDOFF_NOT_ALLOWED" });

    // Parse the parts: only the goals this target has; each part needs something.
    const parts = new Map<number, { targetAmount: number | null; targetOrderCount: number | null }>();
    for (const a of list) {
      const memberId = parseId(a?.employeeId, "employeeId");
      if (parts.has(memberId)) throw new ServiceError("Each member can appear only once", 400, { code: "DUPLICATE_MEMBER", memberId });
      const part = {
        targetAmount: source.targetAmount === null ? null : shareValue(a?.targetAmount, "Amount", false),
        targetOrderCount: source.targetOrderCount === null ? null : shareValue(a?.targetOrderCount, "Orders", true),
      };
      if (!((part.targetAmount ?? 0) > 0 || (part.targetOrderCount ?? 0) > 0)) continue; // 0 = this member gets nothing
      parts.set(memberId, part);
    }
    if (!parts.size) throw new ServiceError("Give an amount or orders to at least one member", 400, { field: "allocations" });

    const paise = Array.from(parts.values()).reduce((s, p) => s + Math.round((p.targetAmount ?? 0) * 100), 0);
    const orders = Array.from(parts.values()).reduce((s, p) => s + (p.targetOrderCount ?? 0), 0);
    const rupees = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    if (source.targetAmount !== null && paise >= Math.round(source.targetAmount * 100)) {
      throw new ServiceError(`You give ${rupees(paise)} but your target is ${rupees(Math.round(source.targetAmount * 100))}. Keep part of it yourself — give less than your target.`, 400, { code: "HANDOFF_TOO_MUCH", field: "allocations" });
    }
    if (source.targetOrderCount !== null && orders >= source.targetOrderCount) {
      throw new ServiceError(`You give ${orders} orders but your target is ${source.targetOrderCount}. Keep at least 1 order yourself — give fewer than your target.`, 400, { code: "HANDOFF_TOO_MUCH", field: "allocations" });
    }

    // Members: active people of my team (same check as creating a target for them).
    const assignees = await resolveAssignees(caller, { assignmentType: "employee", employeeIds: Array.from(parts.keys()) });
    await assertEligible(assignees);
    const companyId = companyOf(caller);
    const me = fullName(await sequelize.query(`SELECT "firstName", "lastName", "email" FROM "users" WHERE "id" = :id`, { replacements: { id: caller.userId }, type: QueryTypes.SELECT, transaction }).then((r: any[]) => r[0] ?? {}));
    const created: { employeeId: number; targetId: number; targetAmount: number | null; targetOrderCount: number | null }[] = [];
    for (const a of [...assignees].sort((x, y) => x.id - y.id)) {
      const part = parts.get(a.id)!;
      const amount = part.targetAmount && part.targetAmount > 0 ? part.targetAmount : null;
      const count = part.targetOrderCount && part.targetOrderCount > 0 ? part.targetOrderCount : null;
      const input: TargetInput = {
        name: source.name,
        periodType: source.periodType as any,
        startDate: source.startDate,
        endDate: source.endDate,
        targetType: amount !== null && count !== null ? "both" : amount !== null ? "amount" : "orders",
        targetAmount: amount,
        targetOrderCount: count,
        description: `Given by ${me} from their target "${source.name}".${note ? ` ${note}` : ""}`,
      };
      try {
        const t = await insertPlanned(caller, companyId, { assignee: a, input, scope: "overall", productMode: null, productIds: [], quantityUnit: null }, null, null, transaction);
        created.push({ employeeId: a.id, targetId: t.id, targetAmount: amount, targetOrderCount: count });
      } catch (e: any) {
        if (e instanceof ServiceError && e.meta?.code === "DUPLICATE_TARGET") {
          throw new ServiceError(`${fullName(a.user)} already has a ${source.periodType} target in these dates ("${(e.message.match(/\("([^"]+)"/) || [])[1] ?? "another target"}"). Choose someone else, or change that target.`, 409, { ...e.meta, code: "DUPLICATE_TARGET", memberId: a.id });
        }
        throw e;
      }
    }

    // My target goes down by what I gave (the total stays the same).
    const next = {
      targetAmount: source.targetAmount === null ? null : Math.round(source.targetAmount * 100 - paise) / 100,
      targetOrderCount: source.targetOrderCount === null ? null : source.targetOrderCount - orders,
    };
    // Every goal stays above 0 (checked above), so the target type doesn't change.
    await sequelize.query(
      `UPDATE "sales_targets" SET "targetAmount" = :targetAmount, "targetOrderCount" = :targetOrderCount, "updatedBy" = :by, "updatedAt" = NOW() WHERE "id" = :id`,
      { replacements: { ...next, by: caller.userId, id }, transaction }
    );
    await addHistory(id, "HANDED_OFF", { targetAmount: source.targetAmount, targetOrderCount: source.targetOrderCount }, { ...next, given: created, note }, caller.userId, transaction);
    return { source, created, given: { amount: source.targetAmount === null ? null : paise / 100, orders: source.targetOrderCount === null ? null : orders } };
  });

  const newIds = result.created.map((c) => c.targetId);
  afterWrite.recalc([id, ...newIds]);
  afterWrite.notify("assigned", newIds, caller.userId);
  afterWrite.handedOff(id, caller.userId, result.created.length, result.given);
  return { ...(await getTargetDetails(caller, id)), handOff: { given: result.given, targets: result.created } };
};
