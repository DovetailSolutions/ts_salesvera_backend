import crypto from "crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../config/dbConnection";
import { userHasPermission } from "../../config/checkPermission";
import { ServiceError } from "../shared/serviceError";
import {
  Caller, companyOf, isAdmin, isManager, isEmployee, parseId, fullName, peopleInScope, teamMembers, companyProducts,
  planTargets, insertPlanned, productKeyOf, productIdsOf, findVisibleTarget, targetOwnerSource, serialize, normalizeRow, afterWrite,
  ELIGIBLE_ORDER_SQL, DEDUCTED_ORDER_SQL, ELIGIBLE_SQL, PlannedTarget,
} from "./salesTarget.service";
import { istToday, isoWeekKey, periodRange, periodKeyOf } from "./salesTarget.rules";
import { orderNet, productContribution } from "./salesTarget.math";

// ============================================================
// Sales targets v2 extras (migration 0077): product lookup, bulk
// preview / commit, achievement series, the Owner → Manager → Employee
// dashboard and the sales-eligible flag. Same /admin + /api routes.
// ============================================================

const can = (caller: Caller, module: string, action: string) => userHasPermission(caller.userId, caller.role, module, action);

// ── Products ─────────────────────────────────────────────────────────────

/** GET /sales-targets/options/products?search&ids=1,2&limit — the company's inventory items (product = sub-category id). */
export const productOptions = async (caller: Caller, q: any) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't assign targets", 403);
  const ids = q?.ids ? String(q.ids).split(",").filter(Boolean).map((v) => parseId(v, "ids")) : null;
  return { products: await companyProducts(companyOf(caller), ids, String(q?.search ?? "").trim().slice(0, 60), Number(q?.limit) || 50) };
};

// ── Bulk assignment ──────────────────────────────────────────────────────

const MAX_ROWS = 500;

/** Spreadsheet-style row → a create body. Person by employeeId | employeeCode | email; team by teamManagerId. */
const rowBody = async (companyId: number, row: any, lookups: Map<string, number>) => {
  const body: any = { ...row };
  if (!body.employeeId && !body.teamManagerId && !body.employeeIds) {
    const key = body.employeeCode ? `code:${String(body.employeeCode).trim().toLowerCase()}` : body.email ? `email:${String(body.email).trim().toLowerCase()}` : null;
    if (!key || !lookups.has(key)) throw new ServiceError("Person not found (give employeeId, employeeCode or email)", 400, { field: "employee", code: "UNKNOWN_PERSON" });
    body.employeeId = lookups.get(key);
  }
  delete body.employeeCode;
  delete body.email;
  delete body.rowRef;
  if (typeof body.productIds === "string") body.productIds = body.productIds.split(/[,;]/).map((s: string) => s.trim()).filter(Boolean);
  return body;
};

const lookupsFor = async (companyId: number, rows: any[]) => {
  const codes = rows.map((r) => r?.employeeCode).filter(Boolean).map((c) => String(c).trim().toLowerCase());
  const emails = rows.map((r) => r?.email).filter(Boolean).map((e) => String(e).trim().toLowerCase());
  const m = new Map<string, number>();
  if (!codes.length && !emails.length) return m;
  const found: any[] = await sequelize.query(
    `SELECT u."id", LOWER(u."employeeCode") AS "code", LOWER(u."email") AS "email" FROM "users" u
      WHERE (LOWER(u."employeeCode") IN (:codes) OR LOWER(u."email") IN (:emails))`,
    { replacements: { codes: codes.length ? codes : [""], emails: emails.length ? emails : [""] }, type: QueryTypes.SELECT }
  );
  found.forEach((u) => {
    if (u.code) m.set(`code:${u.code}`, Number(u.id));
    if (u.email) m.set(`email:${u.email}`, Number(u.id));
  });
  return m;
};

type RowResult = { index: number; rowRef: any; status: "valid" | "error" | "created" | "skipped"; targets?: { assigneeId: number; periodType: string; startDate: string; endDate: string; productKey: string; targetId?: number }[]; error?: { message: string; code?: string; field?: string; conflictingTargetId?: number } };

const errOf = (e: any) => ({ message: e?.message || "Invalid row", code: e?.meta?.code, field: e?.meta?.field, conflictingTargetId: e?.meta?.conflictingTargetId });

/** Validates every row without saving: who, period, goals, products, duplicates (existing and inside the file). */
const validateRows = async (caller: Caller, rows: any[]) => {
  if (!Array.isArray(rows) || !rows.length) throw new ServiceError("rows must be a non-empty list", 400, { field: "rows" });
  if (rows.length > MAX_ROWS) throw new ServiceError(`At most ${MAX_ROWS} rows at a time`, 400, { field: "rows" });
  const companyId = companyOf(caller);
  const lookups = await lookupsFor(companyId, rows);
  const seen = new Map<string, number>();
  const results: RowResult[] = [];
  const plans = new Map<number, PlannedTarget[]>();
  for (let i = 0; i < rows.length; i++) {
    const rowRef = rows[i]?.rowRef ?? i + 1;
    try {
      const body = await rowBody(companyId, rows[i], lookups);
      const { plans: p } = await planTargets(caller, body);
      const out: RowResult["targets"] = [];
      for (const t of p) {
        const key = `${t.assignee.type}:${t.assignee.id}:${t.input.periodType}:${productKeyOf(t.productIds)}`;
        // In-file overlap (same person, period type and products, overlapping dates).
        for (const [k, idx] of seen) {
          const [kk, s, e] = k.split("|");
          if (kk === key && s <= t.input.endDate && e >= t.input.startDate) {
            throw new ServiceError(`Overlaps row ${idx + 1} of this upload`, 409, { code: "DUPLICATE_IN_REQUEST" });
          }
        }
        const col = t.assignee.type === "team" ? "teamManagerId" : "employeeId";
        const [dup]: any = await sequelize.query(
          `SELECT "id" FROM "sales_targets" WHERE "companyId" = :companyId AND "${col}" = :id AND "status" = 'active' AND "periodType" = :pt
             AND "productKey" = :pk AND "startDate" <= :e AND "endDate" >= :s LIMIT 1`,
          { replacements: { companyId, id: t.assignee.id, pt: t.input.periodType, pk: productKeyOf(t.productIds), s: t.input.startDate, e: t.input.endDate }, type: QueryTypes.SELECT }
        );
        if (dup) throw new ServiceError("There is already an active target for this person, period and products", 409, { code: "DUPLICATE_TARGET", conflictingTargetId: Number(dup.id) });
        out.push({ assigneeId: t.assignee.id, periodType: t.input.periodType, startDate: t.input.startDate, endDate: t.input.endDate, productKey: productKeyOf(t.productIds) });
      }
      p.forEach((t) => seen.set(`${t.assignee.type}:${t.assignee.id}:${t.input.periodType}:${productKeyOf(t.productIds)}|${t.input.startDate}|${t.input.endDate}`, i));
      plans.set(i, p);
      results.push({ index: i, rowRef, status: "valid", targets: out });
    } catch (e: any) {
      if (!(e instanceof ServiceError)) throw e;
      results.push({ index: i, rowRef, status: "error", error: errOf(e) });
    }
  }
  return { results, plans };
};

const assertBulk = async (caller: Caller) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't assign targets", 403);
  if (!(await can(caller, "sales-target", "create"))) throw new ServiceError("You don't have 'sales-target:create' permission", 403);
  if (!(await can(caller, "sales-target", "bulk_assign"))) throw new ServiceError("You don't have 'sales-target:bulk_assign' permission", 403);
};

/** POST /sales-targets/bulk/preview { rows: [...] } — nothing is saved. */
export const bulkPreview = async (caller: Caller, body: any) => {
  await assertBulk(caller);
  const { results } = await validateRows(caller, body?.rows);
  return {
    rows: results,
    summary: {
      total: results.length,
      valid: results.filter((r) => r.status === "valid").length,
      errors: results.filter((r) => r.status === "error").length,
      targets: results.reduce((s, r) => s + (r.targets?.length ?? 0), 0),
    },
  };
};

const hashOf = (v: any) => crypto.createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex");

/**
 * POST /sales-targets/bulk/commit { idempotencyKey, mode: atomic | valid_only, rows }
 * atomic: every row or nothing (any error → 400 with the row errors).
 * valid_only: valid rows are created, the rest reported.
 * Same idempotencyKey again → the stored result (no new targets); with
 * different rows → 409 IDEMPOTENCY_KEY_REUSED.
 */
export const bulkCommit = async (caller: Caller, body: any) => {
  await assertBulk(caller);
  const companyId = companyOf(caller);
  const key = String(body?.idempotencyKey ?? "").trim();
  if (!key || key.length > 100) throw new ServiceError("idempotencyKey is required (max 100 characters)", 400, { field: "idempotencyKey" });
  const mode = String(body?.mode ?? "atomic").toLowerCase();
  if (!["atomic", "valid_only"].includes(mode)) throw new ServiceError("mode must be atomic or valid_only", 400, { field: "mode" });
  const requestHash = hashOf({ mode, rows: body?.rows });

  const existing: any[] = await sequelize.query(`SELECT * FROM "sales_target_batches" WHERE "companyId" = :companyId AND "idempotencyKey" = :key`, {
    replacements: { companyId, key }, type: QueryTypes.SELECT,
  });
  if (existing.length) {
    if (existing[0].request?.hash !== requestHash) throw new ServiceError("This idempotencyKey was already used for a different upload", 409, { code: "IDEMPOTENCY_KEY_REUSED", batchId: existing[0].id });
    return { ...existing[0].result, replayed: true };
  }

  const { results, plans } = await validateRows(caller, body?.rows);
  const errors = results.filter((r) => r.status === "error");
  if (mode === "atomic" && errors.length) {
    throw new ServiceError(`${errors.length} row${errors.length === 1 ? " has" : "s have"} errors; nothing was saved`, 400, { code: "BULK_ROWS_INVALID", rows: errors });
  }
  const batchId = crypto.randomUUID();
  const createdIds: number[] = [];
  const run = async (i: number, transaction: any) => {
    const out: number[] = [];
    for (const p of [...(plans.get(i) ?? [])].sort((x, y) => x.assignee.id - y.assignee.id)) {
      out.push((await insertPlanned(caller, companyId, p, batchId, null, transaction)).id);
    }
    return out;
  };

  const result = await sequelize.transaction(async (transaction) => {
    // Lock the key so two identical requests can't both create.
    await sequelize.query(`SELECT pg_advisory_xact_lock(hashtext(:k))`, { replacements: { k: `sales_target_batch:${companyId}:${key}` }, transaction });
    const again: any[] = await sequelize.query(`SELECT * FROM "sales_target_batches" WHERE "companyId" = :companyId AND "idempotencyKey" = :key`, {
      replacements: { companyId, key }, type: QueryTypes.SELECT, transaction,
    });
    if (again.length) return { ...again[0].result, replayed: true };

    for (const r of results) {
      if (r.status !== "valid") continue;
      if (mode === "atomic") {
        const ids = await run(r.index, transaction);
        r.status = "created";
        r.targets = r.targets!.map((t, k) => ({ ...t, targetId: ids[k] }));
        createdIds.push(...ids);
      } else {
        // valid_only: each row in its own savepoint; a race-lost duplicate only fails that row.
        try {
          const ids = await sequelize.transaction({ transaction }, (t) => run(r.index, t));
          r.status = "created";
          r.targets = r.targets!.map((t, k) => ({ ...t, targetId: ids[k] }));
          createdIds.push(...ids);
        } catch (e: any) {
          if (!(e instanceof ServiceError)) throw e;
          r.status = "error";
          r.error = errOf(e);
          delete r.targets;
        }
      }
    }
    const res = {
      batchId, mode,
      summary: { total: results.length, created: results.filter((r) => r.status === "created").length, errors: results.filter((r) => r.status === "error").length, targets: createdIds.length },
      rows: results,
    };
    await sequelize.query(
      `INSERT INTO "sales_target_batches" ("id", "companyId", "kind", "mode", "idempotencyKey", "status", "request", "result", "createdBy")
       VALUES (:id, :companyId, 'targets', :mode, :key, 'committed', :request::jsonb, :result::jsonb, :by)`,
      { replacements: { id: batchId, companyId, mode, key, request: JSON.stringify({ hash: requestHash, rows: (body?.rows ?? []).length }), result: JSON.stringify(res), by: caller.userId }, transaction }
    );
    return res;
  });
  if (!result.replayed && createdIds.length) {
    afterWrite.recalc(createdIds);
    afterWrite.notify("assigned", createdIds, caller.userId);
  }
  return result;
};

/** GET /sales-targets/bulk/:batchId — the stored per-row result of a commit. */
export const bulkResult = async (caller: Caller, batchId: string) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't assign targets", 403);
  const rows: any[] = await sequelize.query(`SELECT * FROM "sales_target_batches" WHERE "id" = :id AND "companyId" = :companyId`, {
    replacements: { id: String(batchId).slice(0, 40), companyId: companyOf(caller) }, type: QueryTypes.SELECT,
  });
  if (!rows.length) throw new ServiceError("Batch not found", 404);
  if (isManager(caller) && Number(rows[0].createdBy) !== caller.userId) throw new ServiceError("Batch not found", 404);
  return { ...rows[0].result, createdAt: rows[0].createdAt, createdBy: Number(rows[0].createdBy) };
};

// ── Achievement series ───────────────────────────────────────────────────

const bucketOf = (day: string, g: string) => (g === "daily" ? day : g === "weekly" ? isoWeekKey(day) : day.slice(0, 7));
const bucketsBetween = (start: string, end: string, g: string) => {
  const out: { key: string; from: string; to: string }[] = [];
  for (let d = start; d <= end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)) {
    const k = bucketOf(d, g);
    const last = out[out.length - 1];
    if (last && last.key === k) last.to = d;
    else out.push({ key: k, from: d, to: d });
  }
  return out;
};

/**
 * GET /sales-targets/:id/series?granularity=daily|weekly|monthly — achieved
 * per bucket inside the target's period (net amount, orders, quantity;
 * late cancellations deducted on their cancel day), with the cumulative
 * line and the even-pace line for the chart.
 */
export const targetSeries = async (caller: Caller, id: number, q: any) => {
  const t = await findVisibleTarget(caller, id);
  const g = String(q?.granularity ?? "").toLowerCase() || (t.periodType === "daily" || t.periodType === "weekly" || t.periodType === "monthly" ? "daily" : t.periodType === "quarterly" ? "weekly" : "monthly");
  if (!["daily", "weekly", "monthly"].includes(g)) throw new ServiceError("granularity must be daily, weekly or monthly", 400, { field: "granularity" });
  const replacements: Record<string, any> = {};
  const source = await targetOwnerSource([t], replacements);
  const rows: any[] = source
    ? await sequelize.query(
        `SELECT DISTINCT q."id", 1 AS "sign", (q."createdAt" AT TIME ZONE 'Asia/Kolkata')::date::text AS "day", q."quotation"::text AS "doc"
           FROM ${source} JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL}
         UNION ALL
         SELECT DISTINCT q."id", -1, (COALESCE(CASE WHEN (q."quotation"->>'cancelledAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN (q."quotation"->>'cancelledAt')::timestamptz END, q."updatedAt")
                 AT TIME ZONE 'Asia/Kolkata')::date::text, q."quotation"::text
           FROM ${source} JOIN "quotations" q ON ${DEDUCTED_ORDER_SQL}`,
        { replacements, type: QueryTypes.SELECT }
      )
    : [];
  const ids = t.scope === "product" ? productIdsOf(t) : null;
  const buckets = bucketsBetween(t.startDate, t.endDate, g);
  const acc = new Map(buckets.map((b) => [b.key, { paise: 0, orders: 0, qty: 0 }]));
  for (const r of rows) {
    let doc: any = {};
    try { doc = JSON.parse(r.doc || "{}"); } catch { /* skip */ }
    const c = productContribution(orderNet(doc), ids);
    if (!c.counts) continue;
    const a = acc.get(bucketOf(String(r.day).slice(0, 10), g));
    if (!a) continue;
    const s = Number(r.sign);
    a.paise += s * c.netPaise;
    a.orders += s;
    a.qty += s * c.quantity;
  }
  const totalDays = buckets.reduce((s, b) => s + (Date.parse(b.to) - Date.parse(b.from)) / 86400000 + 1, 0);
  let cumP = 0, cumO = 0, cumQ = 0, days = 0;
  const today = istToday();
  return {
    targetId: t.id,
    granularity: g,
    goals: { amount: t.targetAmount, orders: t.targetOrderCount, quantity: t.targetQuantity ?? null, quantityUnit: t.quantityUnit ?? null },
    points: buckets.map((b) => {
      const a = acc.get(b.key)!;
      cumP += a.paise; cumO += a.orders; cumQ += a.qty;
      days += (Date.parse(b.to) - Date.parse(b.from)) / 86400000 + 1;
      const future = b.from > today;
      const share = days / totalDays;
      return {
        key: b.key, from: b.from, to: b.to, future,
        amount: a.paise / 100, orders: a.orders, quantity: Math.round(a.qty * 1000) / 1000,
        cumulativeAmount: future ? null : cumP / 100, cumulativeOrders: future ? null : cumO, cumulativeQuantity: future ? null : Math.round(cumQ * 1000) / 1000,
        // Even pace: where you'd be at the end of this bucket to finish exactly on time.
        plannedCumulativeAmount: t.targetAmount === null ? null : Math.round(t.targetAmount * share * 100) / 100,
        plannedCumulativeOrders: t.targetOrderCount === null ? null : Math.round(t.targetOrderCount * share * 100) / 100,
        plannedCumulativeQuantity: t.targetQuantity == null ? null : Math.round(Number(t.targetQuantity) * share * 1000) / 1000,
      };
    }),
  };
};

// ── Hierarchy dashboard ──────────────────────────────────────────────────

/**
 * GET /sales-targets/dashboard/hierarchy?period=2026-12|from&to&periodType=monthly
 * Owner / admin: every manager with their team, plus people under no
 * manager. Manager: their own team. Each person: their targets of that
 * period type in the window (overall and product), the combined
 * amount (overall targets only, so no sale counts twice) and outcome.
 */
export const hierarchyDashboard = async (caller: Caller, q: any) => {
  if (isEmployee(caller)) throw new ServiceError("Employees see only their own targets (GET /sales-targets/mine)", 403);
  const companyId = companyOf(caller);
  const today = istToday();
  const periodType = String(q?.periodType ?? "monthly").toLowerCase();
  let from = q?.from ? String(q.from).slice(0, 10) : null;
  let to = q?.to ? String(q.to).slice(0, 10) : null;
  if (!from || !to) {
    if (periodType === "custom") throw new ServiceError("Give from and to for custom dates", 400, { field: "from" });
    const r = periodRange(periodType as any, q?.period ? String(q.period) : periodKeyOf(periodType as any, today));
    from = r.startDate;
    to = r.endDate;
  }
  const scope = await peopleInScope(caller);
  const users: any[] = await sequelize.query(
    `SELECT u."id", u."firstName", u."lastName", u."email", u."role", u."employeeCode", u."status", ${ELIGIBLE_SQL} AS "eligible"
       FROM "users" u WHERE u."id" IN (:scope) AND u."status" = 'active'`,
    { replacements: { scope }, type: QueryTypes.SELECT }
  );
  const rows: any[] = await sequelize.query(
    `SELECT t.* FROM "sales_targets" t WHERE t."companyId" = :companyId AND t."status" = 'active' AND t."periodType" = :periodType
        AND t."startDate" <= :to AND t."endDate" >= :from AND (t."employeeId" IN (:scope) OR t."teamManagerId" IN (:scope))`,
    { replacements: { companyId, periodType, from, to, scope }, type: QueryTypes.SELECT }
  );
  const targets = await serialize(rows.map(normalizeRow), today);
  const byEmployee = new Map<number, any[]>();
  const byTeam = new Map<number, any[]>();
  for (const t of targets) {
    if (t.employee) byEmployee.set(t.employee.id, [...(byEmployee.get(t.employee.id) ?? []), t]);
    else if (t.team?.manager) byTeam.set(t.team.manager.id, [...(byTeam.get(t.team.manager.id) ?? []), t]);
  }
  const brief = (t: any) => ({
    id: t.id, name: t.name, scope: t.scope, products: t.products, startDate: t.startDate, endDate: t.endDate,
    targetAmount: t.targetAmount, achievedAmount: t.achievedAmount, targetOrderCount: t.targetOrderCount, achievedOrders: t.achievedOrders,
    targetQuantity: t.targetQuantity, achievedQuantity: t.achievedQuantity, progressPercent: t.progressPercent, band: t.band,
    lifecycleStatus: t.lifecycleStatus, outcome: t.outcome, parentTargetId: t.parentTarget?.id ?? null,
  });
  const sumOverall = (list: any[]) => {
    const o = list.filter((t) => t.scope === "overall");
    const goal = o.reduce((s, t) => s + (t.targetAmount ?? 0), 0);
    const got = o.reduce((s, t) => s + (t.targetAmount !== null ? t.achievedAmount : 0), 0);
    return { targetAmount: Math.round(goal * 100) / 100, achievedAmount: Math.round(got * 100) / 100, progressPercent: goal ? Math.round((got / goal) * 10000) / 100 : null };
  };
  const node = (u: any) => {
    const own = byEmployee.get(Number(u.id)) ?? [];
    return {
      user: { id: Number(u.id), name: fullName(u), email: u.email, role: u.role, employeeCode: u.employeeCode ?? null, isSalesEligible: !!u.eligible },
      targets: own.map(brief),
      totals: sumOverall(own),
      achieved: own.filter((t) => t.outcome === "ACHIEVED").length,
      missed: own.filter((t) => t.outcome === "MISSED").length,
    };
  };
  const managers = users.filter((u) => u.role === "manager" && (isAdmin(caller) || Number(u.id) === caller.userId));
  const placed = new Set<number>();
  const teams = [];
  // Most senior first so a manager under another manager is shown inside that team too.
  for (const m of managers) {
    const members = (await teamMembers(Number(m.id), companyId)).filter((id) => id !== Number(m.id) && scope.includes(id));
    members.forEach((id) => placed.add(id));
    const memberNodes = users.filter((u) => members.includes(Number(u.id))).map(node);
    const teamTargets = (byTeam.get(Number(m.id)) ?? []).map(brief);
    teams.push({
      manager: node(m),
      teamTargets,
      members: memberNodes.sort((a, b) => (b.totals.progressPercent ?? -1) - (a.totals.progressPercent ?? -1)),
      membersTotals: sumOverall(memberNodes.flatMap((n) => (byEmployee.get(n.user.id) ?? []))),
    });
  }
  managers.forEach((m) => placed.add(Number(m.id)));
  const unassigned = isAdmin(caller) ? users.filter((u) => !placed.has(Number(u.id)) && u.role !== "user" && u.role !== "admin" && u.eligible).map(node) : [];
  const allEmployeeTargets = targets.filter((t) => t.employee);
  return {
    periodType, from, to,
    company: isAdmin(caller) ? { ...sumOverall(allEmployeeTargets), targets: allEmployeeTargets.length,
      achieved: allEmployeeTargets.filter((t) => t.outcome === "ACHIEVED").length, missed: allEmployeeTargets.filter((t) => t.outcome === "MISSED").length } : null,
    teams,
    unassigned,
    note: "Totals add up overall (all-product) employee targets only; product targets are shown per person so a sale is never counted twice.",
  };
};

// ── Sales eligibility ────────────────────────────────────────────────────

/** GET /sales-targets/eligibility — people in scope and whether they get sales targets / incentives. */
export const listEligibility = async (caller: Caller) => {
  if (isEmployee(caller)) throw new ServiceError("Not available", 403);
  const scope = await peopleInScope(caller);
  const rows: any[] = await sequelize.query(
    `SELECT u."id", u."firstName", u."lastName", u."email", u."role", u."employeeCode", u."isSalesEligible", ${ELIGIBLE_SQL} AS "eligible"
       FROM "users" u WHERE u."id" IN (:scope) AND u."status" = 'active' ORDER BY u."firstName", u."id"`,
    { replacements: { scope }, type: QueryTypes.SELECT }
  );
  return {
    people: rows.map((u) => ({
      id: Number(u.id), name: fullName(u), email: u.email, role: u.role, employeeCode: u.employeeCode ?? null,
      isSalesEligible: !!u.eligible, source: u.isSalesEligible === null ? "role_default" : "set",
    })),
  };
};

/** PATCH /sales-targets/eligibility/:userId { isSalesEligible } — admin only. Existing targets stay; new ones need eligible people. */
export const setEligibility = async (caller: Caller, userId: number, body: any) => {
  if (!isAdmin(caller)) throw new ServiceError("Only an admin can change who is marked for sales", 403);
  if (!(await can(caller, "sales-target", "update"))) throw new ServiceError("You don't have 'sales-target:update' permission", 403);
  if (typeof body?.isSalesEligible !== "boolean") throw new ServiceError("isSalesEligible must be true or false", 400, { field: "isSalesEligible" });
  if (!(await peopleInScope(caller)).includes(userId)) throw new ServiceError("Person not found", 404);
  await sequelize.query(`UPDATE "users" SET "isSalesEligible" = :v WHERE "id" = :id`, { replacements: { v: body.isSalesEligible, id: userId } });
  return { userId, isSalesEligible: body.isSalesEligible };
};
