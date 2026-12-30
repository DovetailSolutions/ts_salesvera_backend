import { QueryTypes, Transaction } from "sequelize";
import { sequelize } from "../../config/dbConnection";
import { userHasPermission } from "../../config/checkPermission";
import { sendNotification } from "../../config/notificationService";
import { NotificationType } from "../../app/model/Notification";
import { ServiceError } from "../shared/serviceError";
import {
  Caller, companyOf, isAdmin, isManager, isEmployee, parseId, fullName, peopleInScope, teamMembers, companyProducts,
  COUNTED_ORDER_STATUSES, ELIGIBLE_SQL,
} from "./salesTarget.service";
import { periodRange, periodLabelOf, istToday, PERIOD_TYPES } from "./salesTarget.rules";
import { toPaise, orderNet, productContribution, entitlement, qualifies, describeRule, RuleConditions, RuleReward, WindowTotals } from "./salesTarget.math";
import { METHOD_LABEL, PayoutMethod, assertPayable, dayName, monthName, outstandingPaise, parsePayoutInput, parseReverseReason, payoutStatus, rupees } from "./salesTarget.payout.rules";

// ============================================================
// Sales incentives: rules and one-day challenges (migration 0077).
//
// A rule pays each recipient on their OWN cumulative totals in the rule's
// window: net sales (pre-GST, after discounts; only the selected products'
// lines if products are chosen), units of those products, and orders.
// Below the condition → ₹0. At or above → a fixed amount, or a percentage
// of the FULL qualifying net (₹1,00,000 at 10% → ₹10,000; ₹99,999.99 → ₹0).
//
// LEDGER: sales_incentive_state holds each person's current entitlement;
// every change is posted to sales_incentive_entries as a signed delta
// (earning / reversal / adjustment), so an order cancelled later posts only
// the difference. Entries are idempotent (unique eventKey) and computed
// under a per-person advisory lock. All money is integer paise (BIGINT).
//
// MONTHS: an entry is posted in its earning month (the rule's end date)
// while that month is open. Once a month is finalised its postings never
// change: a later correction posts in the current open month as an
// "adjustment" (e.g. a December challenge reversed in January shows as a
// negative January line).
//
// FROZEN TERMS: drafts can be edited; publishing freezes conditions,
// reward, products, window and recipients (version 1). A published rule
// can only be cancelled (its entitlements are reversed to ₹0).
//
// STACKING: "stack" pays every rule a person qualifies for. "exclusive"
// rules whose dates overlap pay only the highest one for that person (ties:
// the older rule).
// ============================================================

const TAG = "[sales-incentives]";
const can = (caller: Caller, action: "view" | "view_team" | "manage") => userHasPermission(caller.userId, caller.role, "incentive", action);

const ist = (day: string) => `${day}T00:00:00+05:30`;
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
const monthOf = (day: string) => day.slice(0, 7);
const nextMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
};
const rs = (p: number | string | null | undefined) => (p === null || p === undefined ? null : Number(p) / 100);
const inr = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export interface RuleRow {
  id: number;
  companyId: number;
  kind: "challenge" | "regular";
  name: string;
  description: string | null;
  status: "draft" | "published" | "cancelled";
  periodType: string;
  startDate: string;
  endDate: string;
  windowMode: "full_period" | "from_launch";
  windowStart: string | null;
  windowEnd: string | null;
  productIds: number[];
  productKey: string;
  conditions: RuleConditions;
  reward: RuleReward;
  stacking: "stack" | "exclusive";
  version: number;
  createdBy: number;
  publishedAt: string | null;
  [k: string]: any;
}

const asDay = (v: any) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "").slice(0, 10));
const normalize = (r: any): RuleRow => ({
  ...r,
  id: Number(r.id),
  companyId: Number(r.companyId),
  startDate: asDay(r.startDate),
  endDate: asDay(r.endDate),
  productIds: (Array.isArray(r.productIds) ? r.productIds : JSON.parse(r.productIds || "[]")).map(Number),
  conditions: typeof r.conditions === "string" ? JSON.parse(r.conditions) : r.conditions,
  reward: typeof r.reward === "string" ? JSON.parse(r.reward) : r.reward,
  version: Number(r.version),
  createdBy: Number(r.createdBy),
  windowStart: r.windowStart ? new Date(r.windowStart).toISOString() : null,
  windowEnd: r.windowEnd ? new Date(r.windowEnd).toISOString() : null,
  publishedAt: r.publishedAt ? new Date(r.publishedAt).toISOString() : null,
});

/** The rule's counting window [start, end) as instants. full_period: whole IST days; from_launch: from publishing. */
export const windowOf = (r: Pick<RuleRow, "startDate" | "endDate" | "windowMode" | "windowStart" | "windowEnd" | "publishedAt">, now = new Date()) => {
  const periodStart = ist(r.startDate);
  const end = r.windowEnd ?? ist(nextDay(r.endDate));
  let start = r.windowStart ?? periodStart;
  if (!r.windowStart && r.windowMode === "from_launch") {
    const launch = r.publishedAt ?? now.toISOString();
    start = Date.parse(launch) > Date.parse(periodStart) ? launch : periodStart;
  }
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
};

// ── Input ────────────────────────────────────────────────────────────────

const RULE_KEYS = new Set([
  "kind", "name", "description", "periodType", "period", "date", "startDate", "endDate", "windowMode", "productIds",
  "conditions", "reward", "stacking", "employeeIds", "teamManagerId", "allEligible",
]);

const money = (v: unknown, field: string, allowZero = false): number | null => {
  if (v === undefined || v === null || v === "") return null;
  if (!/^\s*\d+(\.\d{1,2})?\s*$/.test(String(v))) throw new ServiceError(`${field} must be an amount in rupees with at most 2 decimals`, 400, { field });
  const p = toPaise(v);
  if (!allowZero && p <= 0) throw new ServiceError(`${field} must be more than 0`, 400, { field });
  if (p > 1_000_000_000_00) throw new ServiceError(`${field} is too large`, 400, { field });
  return p;
};
const whole = (v: unknown, field: string): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new ServiceError(`${field} must be more than 0`, 400, { field });
  return Math.round(n * 1000) / 1000;
};

export interface RuleInput {
  kind: "challenge" | "regular";
  name: string;
  description: string | null;
  periodType: string;
  startDate: string;
  endDate: string;
  windowMode: "full_period" | "from_launch";
  productIds: number[];
  conditions: RuleConditions;
  reward: RuleReward;
  stacking: "stack" | "exclusive";
}

/** Validates a rule body (all money in rupees on the wire, paise inside). */
export const parseRuleInput = async (caller: Caller, b: any, current?: RuleRow): Promise<RuleInput> => {
  const unknown = Object.keys(b ?? {}).filter((k) => !RULE_KEYS.has(k));
  if (unknown.length) throw new ServiceError(`Unknown fields: ${unknown.join(", ")}`, 400, { fields: unknown });
  const pick = (k: string, d: any) => (b?.[k] !== undefined ? b[k] : d);

  const kind = String(pick("kind", current?.kind ?? "challenge")).toLowerCase();
  if (!["challenge", "regular"].includes(kind)) throw new ServiceError("kind must be challenge or regular", 400, { field: "kind" });
  const name = String(pick("name", current?.name ?? "")).trim();
  if (!name) throw new ServiceError("Name is required", 400, { field: "name" });
  if (name.length > 150) throw new ServiceError("Name is too long (150 characters max)", 400, { field: "name" });
  const description = pick("description", current?.description ?? null);

  let periodType: string;
  let startDate: string;
  let endDate: string;
  const periodGiven = ["periodType", "period", "date", "startDate", "endDate"].some((k) => b?.[k] !== undefined);
  if (!periodGiven && current) {
    ({ periodType, startDate, endDate } = current);
  } else if (kind === "challenge") {
    // A challenge is one day (default: today).
    const day = String(b?.date ?? b?.startDate ?? b?.period ?? istToday());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) throw new ServiceError("date must be YYYY-MM-DD", 400, { field: "date" });
    if (b?.endDate !== undefined && b.endDate !== day) throw new ServiceError("A challenge is for one day", 400, { field: "endDate" });
    periodType = "daily";
    startDate = endDate = day;
  } else {
    periodType = String(b?.periodType ?? "monthly").toLowerCase();
    if (!PERIOD_TYPES.includes(periodType as any)) throw new ServiceError(`periodType must be one of ${PERIOD_TYPES.join(", ")}`, 400, { field: "periodType" });
    if (periodType === "custom" || b?.startDate) {
      startDate = String(b?.startDate ?? "");
      endDate = String(b?.endDate ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) {
        throw new ServiceError("startDate and endDate (YYYY-MM-DD, end on or after start) are required", 400, { field: "startDate" });
      }
    } else {
      const r = periodRange(periodType as any, String(b?.period ?? ""));
      startDate = r.startDate;
      endDate = r.endDate;
    }
  }

  const wm = String(pick("windowMode", current?.windowMode ?? "full_period")).toLowerCase();
  const windowMode = wm === "full_day" ? "full_period" : wm;
  if (!["full_period", "from_launch"].includes(windowMode)) throw new ServiceError("windowMode must be full_period (whole day/period) or from_launch", 400, { field: "windowMode" });

  const rawIds: unknown[] = b?.productIds !== undefined ? (Array.isArray(b.productIds) ? b.productIds : []) : current?.productIds ?? [];
  const productIds = Array.from(new Set(rawIds.map((v) => parseId(v, "productIds")))).sort((x, y) => x - y);
  let units = new Map<number, string | null>();
  if (productIds.length) {
    if (productIds.length > 100) throw new ServiceError("At most 100 products", 400, { field: "productIds" });
    const found = await companyProducts(companyOf(caller), productIds, "", 200);
    const missing = productIds.filter((id) => !found.some((p) => p.id === id));
    if (missing.length) throw new ServiceError("Some products aren't in your company's inventory", 400, { field: "productIds", code: "UNKNOWN_PRODUCT", productIds: missing });
    units = new Map(found.map((p) => [p.id, p.unit]));
  }

  const c = b?.conditions !== undefined ? b.conditions ?? {} : null;
  const conditions: RuleConditions = c
    ? {
        minNetPaise: money(c.minNetAmount, "conditions.minNetAmount"),
        minUnits: whole(c.minUnits, "conditions.minUnits"),
        minOrders: c.minOrders === undefined || c.minOrders === null || c.minOrders === "" ? null : Math.floor(whole(c.minOrders, "conditions.minOrders")!),
        logic: String(c.logic ?? "AND").toUpperCase() === "OR" ? "OR" : "AND",
      }
    : current?.conditions ?? ({ logic: "AND" } as RuleConditions);
  if (conditions.minNetPaise == null && conditions.minUnits == null && conditions.minOrders == null) {
    throw new ServiceError("Set at least one condition: minNetAmount, minUnits or minOrders", 400, { field: "conditions" });
  }
  if (conditions.minUnits != null) {
    if (!productIds.length) throw new ServiceError("A unit condition needs products (units of different items can't be added)", 400, { field: "conditions.minUnits", code: "QUANTITY_NEEDS_PRODUCTS" });
    if (new Set(productIds.map((id) => String(units.get(id) || "").toLowerCase())).size > 1) {
      throw new ServiceError("A unit condition can only combine products with the same unit", 400, { field: "conditions.minUnits", code: "INCOMPATIBLE_UNITS" });
    }
  }

  const r = b?.reward !== undefined ? b.reward ?? {} : null;
  let reward: RuleReward;
  if (r) {
    const type = String(r.type ?? "").toLowerCase();
    if (type === "fixed") {
      reward = { type: "fixed", fixedPaise: money(r.amount, "reward.amount"), capPaise: null };
      if (reward.fixedPaise == null) throw new ServiceError("reward.amount is required for a fixed reward", 400, { field: "reward.amount" });
    } else if (type === "percent") {
      const pct = Number(r.percent);
      if (!/^\s*\d+(\.\d{1,2})?\s*$/.test(String(r.percent ?? "")) || !(pct > 0) || pct > 100) {
        throw new ServiceError("reward.percent must be more than 0 and at most 100 (2 decimals)", 400, { field: "reward.percent" });
      }
      reward = { type: "percent", rateBps: Math.round(pct * 100), capPaise: money(r.cap, "reward.cap") };
    } else {
      throw new ServiceError("reward.type must be fixed or percent", 400, { field: "reward.type" });
    }
  } else if (current) {
    reward = current.reward;
  } else {
    throw new ServiceError("reward is required", 400, { field: "reward" });
  }

  const stacking = String(pick("stacking", current?.stacking ?? "stack")).toLowerCase();
  if (!["stack", "exclusive"].includes(stacking)) throw new ServiceError("stacking must be stack or exclusive", 400, { field: "stacking" });

  return {
    kind: kind as RuleInput["kind"], name, description: description === null ? null : String(description).trim() || null,
    periodType, startDate, endDate, windowMode: windowMode as RuleInput["windowMode"], productIds, conditions, reward, stacking: stacking as RuleInput["stacking"],
  };
};

/** Recipients of a rule body: employeeIds[] | teamManagerId (the team) | allEligible (everyone the caller manages). Sales-eligible only. */
const parseRecipients = async (caller: Caller, b: any, required: boolean): Promise<number[] | null> => {
  const given = b?.employeeIds !== undefined || b?.teamManagerId !== undefined || b?.allEligible !== undefined;
  if (!given) {
    if (required) throw new ServiceError("Choose who the rule is for: employeeIds, teamManagerId or allEligible", 400, { field: "employeeIds" });
    return null;
  }
  const companyId = companyOf(caller);
  const scope = new Set(await peopleInScope(caller));
  let ids: number[];
  if (b?.allEligible === true) ids = Array.from(scope);
  else if (b?.teamManagerId !== undefined && b.teamManagerId !== null) {
    const mgr = parseId(b.teamManagerId, "teamManagerId");
    if (!scope.has(mgr)) throw new ServiceError("That team isn't in your scope", 403, { field: "teamManagerId", code: "ASSIGNEE_NOT_ALLOWED" });
    ids = await teamMembers(mgr, companyId);
  } else {
    const raw: unknown[] = Array.isArray(b?.employeeIds) ? b.employeeIds : [];
    ids = Array.from(new Set(raw.map((v) => parseId(v, "employeeIds"))));
    const refused = ids.filter((id) => !scope.has(id));
    if (refused.length) throw new ServiceError("Some people aren't in your scope", 403, { field: "employeeIds", code: "ASSIGNEE_NOT_ALLOWED", userIds: refused });
  }
  if (!ids.length) throw new ServiceError("Choose at least one person", 400, { field: "employeeIds" });
  if (ids.length > 2000) throw new ServiceError("At most 2000 people per rule", 400, { field: "employeeIds" });
  const rows: any[] = await sequelize.query(
    `SELECT u."id", ${ELIGIBLE_SQL} AS "eligible", u."status" FROM "users" u WHERE u."id" IN (:ids)`,
    { replacements: { ids }, type: QueryTypes.SELECT }
  );
  const ok = rows.filter((r) => r.eligible && r.status === "active").map((r) => Number(r.id));
  // Explicit picks must all be eligible; a team / "everyone" just leaves the others out.
  if (Array.isArray(b?.employeeIds) && ok.length !== ids.length) {
    const bad = ids.filter((id) => !ok.includes(id));
    throw new ServiceError("Some people aren't active or aren't marked for sales", 400, { field: "employeeIds", code: "NOT_SALES_ELIGIBLE", userIds: bad });
  }
  if (!ok.length) throw new ServiceError("Nobody in that group is marked for sales", 400, { field: "employeeIds", code: "NOT_SALES_ELIGIBLE" });
  return ok.sort((x, y) => x - y);
};

// ── Totals & entitlement ─────────────────────────────────────────────────

const NOT_DUP = `NOT EXISTS (SELECT 1 FROM "quotations" d WHERE q."guid" IS NOT NULL AND q."guid" <> '' AND d."guid" = q."guid" AND d."id" < q."id"
  AND d."companyId" = q."companyId" AND d."status" IN (${COUNTED_ORDER_STATUSES.map((s) => `'${s}'`).join(", ")}))`;

/** Each person's window totals (orders counted NOW: a cancelled order is off, whenever it was cancelled). */
export const windowTotals = async (rule: RuleRow, userIds: number[], transaction?: Transaction, now = new Date()) => {
  const out = new Map<number, WindowTotals & { orderIds: number[] }>();
  userIds.forEach((u) => out.set(u, { netPaise: 0, units: 0, orders: 0, orderIds: [] }));
  if (!userIds.length) return out;
  const w = windowOf(rule, now);
  const rows: any[] = await sequelize.query(
    `SELECT q."id", q."userId", q."quotation"::text AS "doc" FROM "quotations" q
      WHERE q."companyId" = :companyId AND q."userId" IN (:userIds)
        AND q."createdAt" >= :ws AND q."createdAt" < :we
        AND q."status" IN (${COUNTED_ORDER_STATUSES.map((s) => `'${s}'`).join(", ")}) AND ${NOT_DUP}
      ORDER BY q."id"`,
    { replacements: { companyId: rule.companyId, userIds, ws: w.start, we: w.end }, type: QueryTypes.SELECT, transaction }
  );
  const ids = rule.productIds.length ? new Set(rule.productIds) : null;
  for (const r of rows) {
    let doc: any = {};
    try { doc = JSON.parse(r.doc || "{}"); } catch { /* unreadable: counts nothing */ }
    const c = productContribution(orderNet(doc), ids);
    if (!c.counts) continue;
    const t = out.get(Number(r.userId))!;
    t.netPaise += c.netPaise;
    t.units = Math.round((t.units + c.quantity) * 1000) / 1000;
    t.orders += 1;
    t.orderIds.push(Number(r.id));
  }
  return out;
};

const isFinalized = async (companyId: number, month: string, transaction?: Transaction) =>
  ((await sequelize.query(`SELECT 1 FROM "sales_incentive_months" WHERE "companyId" = :companyId AND "month" = :month`, {
    replacements: { companyId, month }, type: QueryTypes.SELECT, transaction,
  })) as any[]).length > 0;

/** Earning month while open; else the first open month from the current one on. */
export const postingMonthFor = async (companyId: number, earningMonth: string, transaction?: Transaction, today = istToday()) => {
  if (!(await isFinalized(companyId, earningMonth, transaction))) return earningMonth;
  let m = monthOf(today) > earningMonth ? monthOf(today) : nextMonth(earningMonth);
  for (let i = 0; i < 24 && (await isFinalized(companyId, m, transaction)); i++) m = nextMonth(m);
  return m;
};

const loadRules = async (ids: number[], transaction?: Transaction): Promise<RuleRow[]> => {
  if (!ids.length) return [];
  const rows: any[] = await sequelize.query(`SELECT * FROM "sales_incentive_rules" WHERE "id" IN (:ids) ORDER BY "id"`, { replacements: { ids }, type: QueryTypes.SELECT, transaction });
  return rows.map(normalize);
};

/** Published exclusive rules of this person overlapping any of these rules' dates. */
const exclusiveNeighbours = async (userId: number, rules: RuleRow[], transaction: Transaction) => {
  const ex = rules.filter((r) => r.stacking === "exclusive");
  if (!ex.length) return [];
  const rows: any[] = await sequelize.query(
    `SELECT r.* FROM "sales_incentive_rules" r JOIN "sales_incentive_recipients" x ON x."ruleId" = r."id" AND x."userId" = :userId
      WHERE r."status" = 'published' AND r."stacking" = 'exclusive' AND r."companyId" = :companyId
        AND r."startDate" <= :maxEnd AND r."endDate" >= :minStart`,
    {
      replacements: { userId, companyId: ex[0].companyId, minStart: ex.map((r) => r.startDate).sort()[0], maxEnd: ex.map((r) => r.endDate).sort().reverse()[0] },
      type: QueryTypes.SELECT, transaction,
    }
  );
  return rows.map(normalize);
};

type Posted = { ruleId: number; userId: number; prior: number; next: number; delta: number; kind: string; postingMonth: string; qualified: boolean };

/**
 * Recomputes one person's entitlement on the given rules and posts the
 * differences. Idempotent: running it twice posts nothing the second time.
 */
export const recomputeUser = async (userId: number, ruleIds: number[], reason = "recalculated", triggerOrderId: number | null = null, actorId: number | null = null): Promise<Posted[]> => {
  const posted = await sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT pg_advisory_xact_lock(hashtext(:k))`, { replacements: { k: `sales_incentive_user:${userId}` }, transaction });
    let rules = await loadRules(ruleIds, transaction);
    const extra = await exclusiveNeighbours(userId, rules.filter((r) => r.status === "published"), transaction);
    const byId = new Map<number, RuleRow>([...rules, ...extra].map((r) => [r.id, r]));
    rules = Array.from(byId.values());

    // Raw entitlement per rule (cancelled / draft → 0).
    const raw = new Map<number, { amount: number; totals: WindowTotals & { orderIds: number[] } }>();
    for (const r of rules) {
      const totals = r.status === "published" ? (await windowTotals(r, [userId], transaction)).get(userId)! : { netPaise: 0, units: 0, orders: 0, orderIds: [] };
      raw.set(r.id, { amount: r.status === "published" ? entitlement(r.conditions, r.reward, totals) : 0, totals });
    }
    // Exclusive: only the best overlapping one pays.
    const effective = new Map<number, number>();
    for (const r of rules) {
      let amt = raw.get(r.id)!.amount;
      if (r.stacking === "exclusive" && amt > 0) {
        const beaten = rules.some((o) => o.id !== r.id && o.stacking === "exclusive" && o.status === "published" && o.startDate <= r.endDate && o.endDate >= r.startDate
          && (raw.get(o.id)!.amount > amt || (raw.get(o.id)!.amount === amt && o.id < r.id)));
        if (beaten) amt = 0;
      }
      effective.set(r.id, amt);
    }

    const out: Posted[] = [];
    for (const r of rules) {
      const [state]: any[] = await sequelize.query(
        `SELECT * FROM "sales_incentive_state" WHERE "ruleId" = :ruleId AND "userId" = :userId FOR UPDATE`,
        { replacements: { ruleId: r.id, userId }, type: QueryTypes.SELECT, transaction }
      );
      const prior = state ? Number(state.entitlementPaise) : 0;
      const next = effective.get(r.id)!;
      const t = raw.get(r.id)!.totals;
      const q = r.status === "published" && qualifies(r.conditions, t);
      const revision = (state ? Number(state.revision) : 0) + (prior !== next ? 1 : 0);
      if (!state || prior !== next || Number(state.qualifyingPaise) !== t.netPaise || Number(state.orders) !== t.orders || Number(state.units) !== t.units || !!state.qualified !== q) {
        await sequelize.query(
          `INSERT INTO "sales_incentive_state" ("ruleId", "userId", "entitlementPaise", "qualifyingPaise", "units", "orders", "qualified", "revision", "updatedAt")
           VALUES (:ruleId, :userId, :next, :net, :units, :orders, :q, :revision, NOW())
           ON CONFLICT ("ruleId", "userId") DO UPDATE SET "entitlementPaise" = EXCLUDED."entitlementPaise", "qualifyingPaise" = EXCLUDED."qualifyingPaise",
             "units" = EXCLUDED."units", "orders" = EXCLUDED."orders", "qualified" = EXCLUDED."qualified", "revision" = EXCLUDED."revision", "updatedAt" = NOW()`,
          { replacements: { ruleId: r.id, userId, next, net: t.netPaise, units: t.units, orders: t.orders, q, revision }, transaction }
        );
      }
      if (prior === next) continue;
      const earningMonth = monthOf(r.endDate);
      const postingMonth = await postingMonthFor(r.companyId, earningMonth, transaction);
      const delta = next - prior;
      const kind = postingMonth !== earningMonth ? "adjustment" : delta > 0 ? "earning" : "reversal";
      await sequelize.query(
        `INSERT INTO "sales_incentive_entries" ("companyId", "ruleId", "ruleVersion", "userId", "kind", "earningDate", "postingMonth", "priorPaise", "newPaise", "deltaPaise",
                                                "qualifyingPaise", "orderIds", "triggerOrderId", "reason", "eventKey", "actorId")
         VALUES (:companyId, :ruleId, :version, :userId, :kind, :earningDate, :postingMonth, :prior, :next, :delta, :net, :orderIds::jsonb, :trigger, :reason, :eventKey, :actorId)
         ON CONFLICT ("eventKey") DO NOTHING`,
        {
          replacements: {
            companyId: r.companyId, ruleId: r.id, version: r.version, userId, kind, earningDate: r.endDate, postingMonth, prior, next, delta, net: t.netPaise,
            orderIds: JSON.stringify(t.orderIds), trigger: triggerOrderId, reason: String(reason).slice(0, 200), eventKey: `r${r.id}:u${userId}:rev${revision}`, actorId,
          },
          transaction,
        }
      );
      out.push({ ruleId: r.id, userId, prior, next, delta, kind, postingMonth, qualified: q });
    }
    return out;
  });
  for (const p of posted) notifyPosting(p).catch((e) => console.error(`${TAG} notify failed:`, e?.message || e));
  return posted;
};

/** Every recipient of a rule (after publish / cancel / sweep). */
export const recomputeRule = async (ruleId: number, reason = "recalculated", actorId: number | null = null) => {
  const recips: any[] = await sequelize.query(`SELECT "userId" FROM "sales_incentive_recipients" WHERE "ruleId" = :ruleId ORDER BY "userId"`, { replacements: { ruleId }, type: QueryTypes.SELECT });
  let changed = 0;
  for (const r of recips) changed += (await recomputeUser(Number(r.userId), [ruleId], reason, null, actorId)).length;
  return { recipients: recips.length, changed };
};

// ── Notifications ────────────────────────────────────────────────────────

const notifyOnce = async (ruleId: number, userId: number, kind: string, key: string) =>
  ((await sequelize.query(
    `INSERT INTO "sales_incentive_notifications" ("ruleId", "userId", "kind", "key") VALUES (:ruleId, :userId, :kind, :key)
     ON CONFLICT ("ruleId", "userId", "kind", "key") DO NOTHING RETURNING "id"`,
    { replacements: { ruleId, userId, kind, key }, type: QueryTypes.SELECT }
  )) as any[]).length > 0;

const push = async (ruleId: number, userId: number, kind: string, key: string, title: string, body: string, extra: any = {}) => {
  try {
    if (!(await notifyOnce(ruleId, userId, kind, key))) return false;
    await sendNotification({ receiverId: userId, senderId: null, type: NotificationType.SALES_TARGET, title, body, data: { kind, ruleId, screen: "sales_incentive", ...extra } });
    return true;
  } catch (e: any) {
    console.error(`${TAG} notify ${kind} failed:`, e?.message || e);
    return false;
  }
};

const notifyPosting = async (p: Posted) => {
  const [r] = await loadRules([p.ruleId]);
  if (!r) return;
  const label = r.kind === "challenge" ? "challenge" : "incentive";
  if (p.prior === 0 && p.next > 0) {
    await push(r.id, p.userId, "incentive_qualified", `${p.next}`, "Incentive earned", `You reached the "${r.name}" ${label}: ${inr(p.next)}.`, { amount: p.next / 100 });
  } else if (p.delta < 0) {
    await push(r.id, p.userId, "incentive_corrected", `${p.prior}>${p.next}`, "Incentive corrected",
      `"${r.name}": ${inr(p.prior)} → ${inr(p.next)} after an order change${p.kind === "adjustment" ? ` (posted in ${p.postingMonth})` : ""}.`, { amount: p.next / 100, delta: p.delta / 100 });
  } else if (p.prior > 0 && p.next > p.prior) {
    await push(r.id, p.userId, "incentive_increased", `${p.next}`, "Incentive updated", `"${r.name}" now pays you ${inr(p.next)}.`, { amount: p.next / 100 });
  }
};

/** 00:05 IST: final result of every rule that ended yesterday, to each recipient. */
export const runIncentiveClosures = async (today = istToday()) => {
  const y = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const rules: any[] = await sequelize.query(`SELECT "id" FROM "sales_incentive_rules" WHERE "status" = 'published' AND "endDate" = :y`, { replacements: { y }, type: QueryTypes.SELECT });
  let sent = 0;
  for (const { id } of rules) {
    await recomputeRule(Number(id), "period closed");
    const [r] = await loadRules([Number(id)]);
    const states: any[] = await sequelize.query(
      `SELECT x."userId", COALESCE(s."entitlementPaise", 0) AS "amount", COALESCE(s."qualifyingPaise", 0) AS "net"
         FROM "sales_incentive_recipients" x LEFT JOIN "sales_incentive_state" s ON s."ruleId" = x."ruleId" AND s."userId" = x."userId"
        WHERE x."ruleId" = :id`,
      { replacements: { id }, type: QueryTypes.SELECT }
    );
    for (const s of states) {
      const amount = Number(s.amount);
      const body = amount > 0
        ? `"${r.name}" has ended. You earned ${inr(amount)} on ${inr(Number(s.net))} net sales.`
        : `"${r.name}" has ended. Your net sales: ${inr(Number(s.net))} — the condition wasn't reached this time.`;
      if (await push(r.id, Number(s.userId), "incentive_closed", r.endDate, amount > 0 ? "Challenge result: earned" : "Challenge result", body, { amount: amount / 100 })) sent++;
    }
  }
  return { rules: rules.length, sent };
};

/** Every 30 min: rules running or ended in the last 40 days (keeps the ledger right if a hook was missed). */
export const sweepIncentives = async (today = istToday()) => {
  const rows: any[] = await sequelize.query(
    `SELECT "id" FROM "sales_incentive_rules" WHERE "status" = 'published' AND "startDate" <= :today AND "endDate" >= (:today)::date - 40`,
    { replacements: { today }, type: QueryTypes.SELECT }
  );
  for (const r of rows) await recomputeRule(Number(r.id), "periodic check").catch((e) => console.error(`${TAG} sweep ${r.id}:`, e?.message || e));
  return rows.length;
};

/** Sale order created / changed / cancelled → its owner's published rules covering the order's day. */
export const incentivesOnOrder = async (order: any) => {
  const userId = Number(order?.userId);
  const companyId = Number(order?.companyId);
  if (!userId || !companyId) return;
  const day = istToday(order?.createdAt ? new Date(order.createdAt) : new Date());
  const rows: any[] = await sequelize.query(
    `SELECT r."id" FROM "sales_incentive_rules" r JOIN "sales_incentive_recipients" x ON x."ruleId" = r."id" AND x."userId" = :userId
      WHERE r."companyId" = :companyId AND r."status" = 'published' AND :day BETWEEN r."startDate" AND r."endDate"`,
    { replacements: { userId, companyId, day }, type: QueryTypes.SELECT }
  );
  if (rows.length) await recomputeUser(userId, rows.map((r) => Number(r.id)), order?.status && ["cancelled", "rejected", "deleted"].includes(order.status) ? `order ${order.status}` : "order changed", Number(order?.id) || null);
};

// ── Rules API ────────────────────────────────────────────────────────────

const assertManage = async (caller: Caller) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't manage incentives", 403);
  if (!(await can(caller, "manage"))) throw new ServiceError("You don't have 'incentive:manage' permission", 403);
};

const recipientsOf = async (ruleIds: number[]) => {
  const m = new Map<number, number[]>();
  if (!ruleIds.length) return m;
  const rows: any[] = await sequelize.query(`SELECT "ruleId", "userId" FROM "sales_incentive_recipients" WHERE "ruleId" IN (:ruleIds) ORDER BY "userId"`, { replacements: { ruleIds }, type: QueryTypes.SELECT });
  rows.forEach((r) => m.set(Number(r.ruleId), [...(m.get(Number(r.ruleId)) ?? []), Number(r.userId)]));
  return m;
};

const people = async (ids: number[]) => {
  if (!ids.length) return new Map<number, any>();
  const rows: any[] = await sequelize.query(`SELECT "id", "firstName", "lastName", "email", "role", "employeeCode" FROM "users" WHERE "id" IN (:ids)`, { replacements: { ids }, type: QueryTypes.SELECT });
  return new Map(rows.map((u) => [Number(u.id), { id: Number(u.id), name: fullName(u), email: u.email, role: u.role, employeeCode: u.employeeCode ?? null }]));
};

const productLabel = async (companyId: number, ids: number[]) => {
  if (!ids.length) return { label: "all products", products: [] as any[] };
  const ps = await companyProducts(companyId, ids, "", 200);
  return { label: ps.map((p) => p.name).join(", ") || "the selected products", products: ps.map((p) => ({ id: p.id, name: p.name, unit: p.unit })) };
};

/** API shape of a rule (money in rupees). */
const present = async (r: RuleRow, recipients: number[] | undefined, opts: { showRecipients: boolean }) => {
  const { label, products } = await productLabel(r.companyId, r.productIds);
  const w = windowOf(r);
  const names = opts.showRecipients ? await people(recipients ?? []) : new Map();
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    description: r.description,
    status: r.status,
    lifecycleStatus: r.status === "cancelled" ? "CANCELLED" : r.status === "draft" ? "DRAFT" : istToday() < r.startDate ? "UPCOMING" : istToday() > r.endDate ? "CLOSED" : "ACTIVE",
    periodType: r.periodType,
    startDate: r.startDate,
    endDate: r.endDate,
    periodLabel: periodLabelOf(r.periodType, r.startDate, r.endDate),
    windowMode: r.windowMode,
    window: { start: w.start, end: w.end, final: r.status !== "draft" }, // a draft's from_launch start moves until it is published
    products,
    conditions: {
      minNetAmount: rs(r.conditions.minNetPaise ?? null),
      minUnits: r.conditions.minUnits ?? null,
      minOrders: r.conditions.minOrders ?? null,
      logic: r.conditions.logic,
    },
    reward: r.reward.type === "fixed"
      ? { type: "fixed", amount: rs(r.reward.fixedPaise ?? 0) }
      : { type: "percent", percent: (r.reward.rateBps ?? 0) / 100, cap: rs(r.reward.capPaise ?? null) },
    stacking: r.stacking,
    version: r.version,
    summary: describeRule(r.conditions, r.reward, label),
    amountBasis: "net_pre_gst",
    recipientCount: recipients?.length ?? 0,
    recipients: opts.showRecipients ? (recipients ?? []).map((id) => names.get(id) ?? { id }) : undefined,
    publishedAt: r.publishedAt,
    createdAt: r.createdAt,
  };
};

/** Live progress of people on a rule (money in rupees). */
const progressRows = async (r: RuleRow, userIds: number[]) => {
  const totals = await windowTotals(r, userIds);
  const states: any[] = userIds.length
    ? await sequelize.query(`SELECT * FROM "sales_incentive_state" WHERE "ruleId" = :id AND "userId" IN (:userIds)`, { replacements: { id: r.id, userIds }, type: QueryTypes.SELECT })
    : [];
  const st = new Map(states.map((s) => [Number(s.userId), s]));
  const names = await people(userIds);
  return userIds.map((u) => {
    const t = totals.get(u)!;
    const s = st.get(u);
    const live = r.status === "cancelled" ? 0 : entitlement(r.conditions, r.reward, t);
    const posted = s ? Number(s.entitlementPaise) : 0;
    const min = r.conditions.minNetPaise ?? null;
    return {
      user: names.get(u) ?? { id: u },
      netSales: t.netPaise / 100,
      units: t.units,
      orders: t.orders,
      qualified: r.status !== "cancelled" && qualifies(r.conditions, t),
      remainingToQualify: {
        netAmount: min === null ? null : Math.max(0, min - t.netPaise) / 100,
        units: r.conditions.minUnits == null ? null : Math.max(0, r.conditions.minUnits - t.units),
        orders: r.conditions.minOrders == null ? null : Math.max(0, r.conditions.minOrders - t.orders),
      },
      progressPercent: min ? Math.round((t.netPaise / min) * 10000) / 100 : null,
      earned: posted / 100, // posted to the ledger
      estimated: live / 100, // what the current orders give (exclusive rules may pay less)
      orderIds: t.orderIds,
    };
  });
};

/** POST /incentives/rules/preview — what would this rule pay right now? Nothing is saved. */
export const previewRule = async (caller: Caller, body: any) => {
  await assertManage(caller);
  const input = await parseRuleInput(caller, body);
  const recipients = (await parseRecipients(caller, body, true))!;
  const fake: RuleRow = { ...input, id: 0, companyId: companyOf(caller), status: "draft", productKey: input.productIds.join(","), windowStart: null, windowEnd: null, version: 0, createdBy: caller.userId, publishedAt: null };
  const rows = await progressRows(fake, recipients.slice(0, 500));
  const { label } = await productLabel(fake.companyId, fake.productIds);
  return {
    summary: describeRule(input.conditions, input.reward, label),
    window: windowOf(fake),
    recipientCount: recipients.length,
    qualifiedNow: rows.filter((r) => r.qualified).length,
    estimatedTotal: rows.reduce((s, r) => s + Math.round(r.estimated * 100), 0) / 100,
    rows: rows.map(({ orderIds, earned, ...rest }) => rest),
  };
};

/** POST /incentives/rules — a draft (publish: true publishes at once). */
export const createRule = async (caller: Caller, body: any) => {
  await assertManage(caller);
  const { publish, ...rest } = body ?? {};
  const input = await parseRuleInput(caller, rest);
  const recipients = (await parseRecipients(caller, rest, true))!;
  const id = await sequelize.transaction(async (transaction) => {
    const [row]: any = await sequelize.query(
      `INSERT INTO "sales_incentive_rules" ("companyId", "kind", "name", "description", "status", "periodType", "startDate", "endDate", "windowMode",
                                            "productIds", "productKey", "conditions", "reward", "stacking", "version", "createdBy")
       VALUES (:companyId, :kind, :name, :description, 'draft', :periodType, :startDate, :endDate, :windowMode,
               :productIds::jsonb, :productKey, :conditions::jsonb, :reward::jsonb, :stacking, 0, :createdBy) RETURNING "id"`,
      {
        replacements: {
          companyId: companyOf(caller), ...input, productIds: JSON.stringify(input.productIds), productKey: input.productIds.join(","),
          conditions: JSON.stringify(input.conditions), reward: JSON.stringify(input.reward), createdBy: caller.userId,
        },
        type: QueryTypes.SELECT, transaction,
      }
    );
    await sequelize.query(`INSERT INTO "sales_incentive_recipients" ("ruleId", "userId") SELECT :id, unnest(ARRAY[:recipients]::int[])`, { replacements: { id: row.id, recipients }, transaction });
    return Number(row.id);
  });
  if (publish === true) return publishRule(caller, id);
  return getRule(caller, id);
};

const findRule = async (caller: Caller, id: number, transaction?: Transaction, lock = false): Promise<RuleRow> => {
  const rows: any[] = await sequelize.query(`SELECT * FROM "sales_incentive_rules" WHERE "id" = :id AND "companyId" = :companyId ${lock ? "FOR UPDATE" : ""}`, {
    replacements: { id, companyId: companyOf(caller) }, type: QueryTypes.SELECT, transaction,
  });
  if (!rows.length) throw new ServiceError("Incentive rule not found", 404);
  return normalize(rows[0]);
};

/** PATCH /incentives/rules/:id — drafts only (published terms are frozen). */
export const updateRule = async (caller: Caller, id: number, body: any) => {
  await assertManage(caller);
  await sequelize.transaction(async (transaction) => {
    const current = await findRule(caller, id, transaction, true);
    if (current.status !== "draft") throw new ServiceError("A published rule's terms are frozen. Cancel it and create a new one.", 409, { code: "RULE_FROZEN" });
    const input = await parseRuleInput(caller, body, current);
    const recipients = await parseRecipients(caller, body, false);
    await sequelize.query(
      `UPDATE "sales_incentive_rules" SET "kind" = :kind, "name" = :name, "description" = :description, "periodType" = :periodType, "startDate" = :startDate,
              "endDate" = :endDate, "windowMode" = :windowMode, "productIds" = :productIds::jsonb, "productKey" = :productKey, "conditions" = :conditions::jsonb,
              "reward" = :reward::jsonb, "stacking" = :stacking, "updatedAt" = NOW() WHERE "id" = :id`,
      { replacements: { id, ...input, productIds: JSON.stringify(input.productIds), productKey: input.productIds.join(","), conditions: JSON.stringify(input.conditions), reward: JSON.stringify(input.reward) }, transaction }
    );
    if (recipients) {
      await sequelize.query(`DELETE FROM "sales_incentive_recipients" WHERE "ruleId" = :id`, { replacements: { id }, transaction });
      await sequelize.query(`INSERT INTO "sales_incentive_recipients" ("ruleId", "userId") SELECT :id, unnest(ARRAY[:recipients]::int[])`, { replacements: { id, recipients }, transaction });
    }
  });
  return getRule(caller, id);
};

/** POST /incentives/rules/:id/publish — freezes the terms (version 1), fixes the window, notifies recipients, credits orders already in the window. */
export const publishRule = async (caller: Caller, id: number) => {
  await assertManage(caller);
  const r = await sequelize.transaction(async (transaction) => {
    const current = await findRule(caller, id, transaction, true);
    if (current.status === "published") throw new ServiceError("Already published", 409, { code: "ALREADY_PUBLISHED" });
    if (current.status !== "draft") throw new ServiceError("A cancelled rule can't be published", 409, { code: "RULE_CANCELLED" });
    if (current.endDate < istToday()) throw new ServiceError("This rule's dates are in the past", 400, { code: "PERIOD_ENDED", field: "endDate" });
    const now = new Date();
    const w = windowOf({ ...current, publishedAt: now.toISOString() }, now);
    await sequelize.query(
      `UPDATE "sales_incentive_rules" SET "status" = 'published', "version" = 1, "publishedBy" = :by, "publishedAt" = :now, "windowStart" = :ws, "windowEnd" = :we, "updatedAt" = NOW() WHERE "id" = :id`,
      { replacements: { id, by: caller.userId, now: now.toISOString(), ws: w.start, we: w.end }, transaction }
    );
    return { ...current, publishedAt: now.toISOString(), windowStart: w.start, windowEnd: w.end };
  });
  const recips = (await recipientsOf([id])).get(id) ?? [];
  const { label } = await productLabel(r.companyId, r.productIds);
  const startsLater = istToday() < r.startDate;
  for (const u of recips) {
    push(id, u, "incentive_launch", "v1", r.kind === "challenge" ? "New sales challenge" : "New incentive",
      `${r.name}: ${describeRule(r.conditions, r.reward, label)}${startsLater ? ` Starts ${r.startDate}.` : ""}`).catch(() => {});
  }
  await recomputeRule(id, "published", caller.userId);
  return getRule(caller, id);
};

/** POST /incentives/rules/:id/cancel — stops the rule; anything already earned is reversed (a negative entry). */
export const cancelRule = async (caller: Caller, id: number, body: any) => {
  await assertManage(caller);
  const reason = String(body?.reason ?? "").trim().slice(0, 150);
  await sequelize.transaction(async (transaction) => {
    const current = await findRule(caller, id, transaction, true);
    if (current.status === "cancelled") throw new ServiceError("Already cancelled", 409, { code: "RULE_CANCELLED" });
    await sequelize.query(`UPDATE "sales_incentive_rules" SET "status" = 'cancelled', "cancelledBy" = :by, "cancelledAt" = NOW(), "updatedAt" = NOW() WHERE "id" = :id`, {
      replacements: { id, by: caller.userId }, transaction,
    });
  });
  await recomputeRule(id, `rule cancelled${reason ? `: ${reason}` : ""}`, caller.userId);
  return getRule(caller, id);
};

/** Rules a caller may see: managers of incentives → all of the company; others → rules they (or, for managers, their team) are in. */
const visibleRuleClause = async (caller: Caller, rep: Record<string, any>) => {
  rep.companyId = companyOf(caller);
  if (await can(caller, "manage")) return `r."companyId" = :companyId`;
  rep.visiblePeople = isManager(caller) && (await can(caller, "view_team")) ? await teamMembers(caller.userId, rep.companyId) : [caller.userId];
  return `r."companyId" = :companyId AND r."status" <> 'draft' AND EXISTS (SELECT 1 FROM "sales_incentive_recipients" x WHERE x."ruleId" = r."id" AND x."userId" IN (:visiblePeople))`;
};

const assertView = async (caller: Caller) => {
  if (!isAdmin(caller) && !isManager(caller) && !isEmployee(caller)) throw new ServiceError("Incentives are not available for your role", 403);
  if (!(await can(caller, "view")) && !(await can(caller, "manage"))) throw new ServiceError("You don't have 'incentive:view' permission", 403);
};

/** GET /incentives/rules?status&kind&from&to&page&limit */
export const listRules = async (caller: Caller, q: any) => {
  await assertView(caller);
  const rep: Record<string, any> = {};
  const where = [await visibleRuleClause(caller, rep)];
  if (q?.status) { rep.status = String(q.status); where.push(`r."status" = :status`); }
  if (q?.kind) { rep.kind = String(q.kind); where.push(`r."kind" = :kind`); }
  if (q?.from) { rep.from = String(q.from).slice(0, 10); where.push(`r."endDate" >= :from`); }
  if (q?.to) { rep.to = String(q.to).slice(0, 10); where.push(`r."startDate" <= :to`); }
  const limit = Math.min(Math.max(Number(q?.limit) || 20, 1), 100);
  const page = Math.max(Number(q?.page) || 1, 1);
  const [{ total }]: any = await sequelize.query(`SELECT COUNT(*)::int AS "total" FROM "sales_incentive_rules" r WHERE ${where.join(" AND ")}`, { replacements: rep, type: QueryTypes.SELECT });
  const rows: any[] = await sequelize.query(
    `SELECT r.* FROM "sales_incentive_rules" r WHERE ${where.join(" AND ")} ORDER BY r."startDate" DESC, r."id" DESC LIMIT :limit OFFSET :offset`,
    { replacements: { ...rep, limit, offset: (page - 1) * limit }, type: QueryTypes.SELECT }
  );
  const rules = rows.map(normalize);
  const recips = await recipientsOf(rules.map((r) => r.id));
  const mine: any[] = rules.length
    ? await sequelize.query(`SELECT "ruleId", "entitlementPaise", "qualifyingPaise", "qualified" FROM "sales_incentive_state" WHERE "userId" = :me AND "ruleId" IN (:ids)`, {
        replacements: { me: caller.userId, ids: rules.map((r) => r.id) }, type: QueryTypes.SELECT,
      })
    : [];
  const myState = new Map(mine.map((s) => [Number(s.ruleId), s]));
  return {
    total, page, limit,
    rules: await Promise.all(rules.map(async (r) => ({
      ...(await present(r, recips.get(r.id), { showRecipients: false })),
      me: (recips.get(r.id) ?? []).includes(caller.userId)
        ? { earned: Number(myState.get(r.id)?.entitlementPaise ?? 0) / 100, netSales: Number(myState.get(r.id)?.qualifyingPaise ?? 0) / 100, qualified: !!myState.get(r.id)?.qualified }
        : null,
    }))),
  };
};

/** GET /incentives/rules/:id — terms + live progress (employees: own row only; amounts of others need incentive:view_team). */
export const getRule = async (caller: Caller, id: number) => {
  await assertView(caller);
  const rep: Record<string, any> = { id };
  const rows: any[] = await sequelize.query(`SELECT r.* FROM "sales_incentive_rules" r WHERE r."id" = :id AND ${await visibleRuleClause(caller, rep)}`, { replacements: rep, type: QueryTypes.SELECT });
  if (!rows.length) throw new ServiceError("Incentive rule not found", 404);
  const r = normalize(rows[0]);
  const recips = (await recipientsOf([id])).get(id) ?? [];
  const manage = await can(caller, "manage");
  const team = manage || ((await can(caller, "view_team")) && (isAdmin(caller) || isManager(caller)));
  let visible = [caller.userId].filter((u) => recips.includes(u));
  if (team) {
    const scope = new Set(isAdmin(caller) || manage ? recips : await teamMembers(caller.userId, r.companyId));
    visible = recips.filter((u) => scope.has(u));
  }
  return {
    ...(await present(r, recips, { showRecipients: team })),
    progress: await progressRows(r, visible.slice(0, 500)),
    canManage: manage && r.status !== "cancelled",
    canEdit: manage && r.status === "draft",
  };
};

/** GET /incentives/mine — my running and upcoming challenges / rules with live progress, and this month's total. */
export const getMyIncentives = async (caller: Caller) => {
  await assertView(caller);
  const today = istToday();
  const rows: any[] = await sequelize.query(
    `SELECT r.* FROM "sales_incentive_rules" r JOIN "sales_incentive_recipients" x ON x."ruleId" = r."id" AND x."userId" = :me
      WHERE r."companyId" = :companyId AND r."status" = 'published' AND r."endDate" >= (:today)::date - 7
      ORDER BY r."startDate", r."id" LIMIT 100`,
    { replacements: { me: caller.userId, companyId: companyOf(caller), today }, type: QueryTypes.SELECT }
  );
  const rules = rows.map(normalize);
  const items = [];
  for (const r of rules) {
    const [p] = await progressRows(r, [caller.userId]);
    items.push({ ...(await present(r, undefined, { showRecipients: false })), progress: p });
  }
  const month = monthOf(today);
  const [sum]: any = await sequelize.query(
    `SELECT COALESCE(SUM("deltaPaise"), 0)::bigint AS "net" FROM "sales_incentive_entries" WHERE "companyId" = :companyId AND "userId" = :me AND "postingMonth" = :month`,
    { replacements: { companyId: companyOf(caller), me: caller.userId, month }, type: QueryTypes.SELECT }
  );
  return {
    month,
    monthToDate: Number(sum.net) / 100,
    active: items.filter((i) => i.lifecycleStatus === "ACTIVE"),
    upcoming: items.filter((i) => i.lifecycleStatus === "UPCOMING"),
    recentlyClosed: items.filter((i) => i.lifecycleStatus === "CLOSED"),
  };
};

// ── Statements & month close ─────────────────────────────────────────────

const parseMonth = (v: any) => {
  const m = String(v ?? monthOf(istToday()));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new ServiceError("month must be YYYY-MM", 400, { field: "month" });
  return m;
};

/** Whose statement may the caller read? Self always (with incentive:view); others need view_team and scope. */
const assertStatementAccess = async (caller: Caller, userId: number) => {
  await assertView(caller);
  if (userId === caller.userId) return;
  if (isEmployee(caller) || !(await can(caller, "view_team"))) throw new ServiceError("You can only see your own incentives", 403, { code: "TEAM_AMOUNTS_HIDDEN" });
  if (!(await peopleInScope(caller)).includes(userId)) throw new ServiceError("That person isn't in your team", 403);
};

/** GET /incentives/statement?month=YYYY-MM&userId= — one person's month: every posting, totals and status. */
export const getStatement = async (caller: Caller, q: any) => {
  const month = parseMonth(q?.month);
  const userId = q?.userId ? parseId(q.userId, "userId") : caller.userId;
  await assertStatementAccess(caller, userId);
  const companyId = companyOf(caller);
  const entries: any[] = await sequelize.query(
    `SELECT e.*, r."name" AS "ruleName", r."kind" AS "ruleKind" FROM "sales_incentive_entries" e JOIN "sales_incentive_rules" r ON r."id" = e."ruleId"
      WHERE e."companyId" = :companyId AND e."userId" = :userId AND e."postingMonth" = :month ORDER BY e."createdAt", e."id"`,
    { replacements: { companyId, userId, month }, type: QueryTypes.SELECT }
  );
  const sum = (f: (e: any) => boolean) => entries.filter(f).reduce((s, e) => s + Number(e.deltaPaise), 0);
  const byRule = new Map<number, any>();
  for (const e of entries) {
    const k = Number(e.ruleId);
    const cur = byRule.get(k) ?? { ruleId: k, name: e.ruleName, kind: e.ruleKind, earningDate: asDay(e.earningDate), net: 0 };
    cur.net += Number(e.deltaPaise);
    byRule.set(k, cur);
  }
  const finalized = await isFinalized(companyId, month);
  const u = (await people([userId])).get(userId);
  return {
    month,
    status: finalized ? "FINALIZED" : month < monthOf(istToday()) ? "PENDING_FINALIZATION" : "OPEN",
    user: u ?? { id: userId },
    totals: {
      earned: sum((e) => e.kind === "earning") / 100,
      reversed: sum((e) => e.kind === "reversal") / 100,
      adjustments: sum((e) => e.kind === "adjustment") / 100,
      net: sum(() => true) / 100,
    },
    payout: await payoutSection(caller, companyId, userId, month, finalized, sum(() => true)),
    byRule: Array.from(byRule.values()).map((r) => ({ ...r, net: r.net / 100 })),
    entries: entries.map((e) => ({
      id: Number(e.id),
      ruleId: Number(e.ruleId),
      ruleName: e.ruleName,
      ruleVersion: Number(e.ruleVersion),
      kind: e.kind, // earning | reversal | adjustment
      earningDate: asDay(e.earningDate),
      postingMonth: e.postingMonth,
      previous: Number(e.priorPaise) / 100,
      current: Number(e.newPaise) / 100,
      amount: Number(e.deltaPaise) / 100, // signed
      qualifyingNetSales: Number(e.qualifyingPaise) / 100,
      orderIds: Array.isArray(e.orderIds) ? e.orderIds : JSON.parse(e.orderIds || "[]"),
      triggerOrderId: e.triggerOrderId ? Number(e.triggerOrderId) : null,
      reason: e.reason,
      createdAt: e.createdAt,
    })),
  };
};

/** GET /incentives/statements?month= — everyone in scope with their month total (needs incentive:view_team). */
export const listStatements = async (caller: Caller, q: any) => {
  await assertView(caller);
  if (isEmployee(caller) || !(await can(caller, "view_team"))) throw new ServiceError("You can only see your own incentives", 403, { code: "TEAM_AMOUNTS_HIDDEN" });
  const month = parseMonth(q?.month);
  const companyId = companyOf(caller);
  const scope = await peopleInScope(caller);
  const rows: any[] = scope.length
    ? await sequelize.query(
        `SELECT e."userId", SUM(CASE WHEN e."kind" = 'earning' THEN e."deltaPaise" ELSE 0 END)::bigint AS "earned",
                SUM(CASE WHEN e."kind" = 'reversal' THEN e."deltaPaise" ELSE 0 END)::bigint AS "reversed",
                SUM(CASE WHEN e."kind" = 'adjustment' THEN e."deltaPaise" ELSE 0 END)::bigint AS "adjustments",
                SUM(e."deltaPaise")::bigint AS "net", COUNT(*)::int AS "entries"
           FROM "sales_incentive_entries" e WHERE e."companyId" = :companyId AND e."postingMonth" = :month AND e."userId" IN (:scope)
          GROUP BY e."userId" ORDER BY SUM(e."deltaPaise") DESC`,
        { replacements: { companyId, month, scope }, type: QueryTypes.SELECT }
      )
    : [];
  const names = await people(rows.map((r) => Number(r.userId)));
  const finalized = await isFinalized(companyId, month);
  const paid = await paidByUser(companyId, rows.map((r) => Number(r.userId)), month);
  const paidOf = (r: any) => paid.get(Number(r.userId)) ?? 0;
  const dueOf = (r: any) => (finalized ? outstandingPaise(Number(r.net), paidOf(r)) : 0); // only a finalised month is payable
  const ready = await payoutsReady();
  return {
    month,
    status: finalized ? "FINALIZED" : month < monthOf(istToday()) ? "PENDING_FINALIZATION" : "OPEN",
    total: rows.reduce((s, r) => s + Number(r.net), 0) / 100,
    // Payments ("Mark paid"): only for a finalised month, by an admin / owner.
    paymentsReady: ready,
    canPay: ready && finalized && (await canRecordPayouts(caller)),
    totalPaid: rows.reduce((s, r) => s + paidOf(r), 0) / 100,
    totalDue: rows.reduce((s, r) => s + dueOf(r), 0) / 100,
    people: rows.map((r) => ({
      user: names.get(Number(r.userId)) ?? { id: Number(r.userId) },
      earned: Number(r.earned) / 100, reversed: Number(r.reversed) / 100, adjustments: Number(r.adjustments) / 100, net: Number(r.net) / 100, entries: r.entries,
      paid: paidOf(r) / 100,
      due: dueOf(r) / 100,
      payoutStatus: payoutStatus(Number(r.net), paidOf(r)),
    })),
  };
};

/** GET /incentives/months — which months are finalised. */
export const listMonths = async (caller: Caller) => {
  await assertView(caller);
  const rows: any[] = await sequelize.query(`SELECT "month", "finalizedAt", "finalizedBy" FROM "sales_incentive_months" WHERE "companyId" = :companyId ORDER BY "month" DESC LIMIT 36`, {
    replacements: { companyId: companyOf(caller) }, type: QueryTypes.SELECT,
  });
  return { currentMonth: monthOf(istToday()), finalized: rows };
};

/**
 * POST /incentives/months/:month/finalize — closes a past month: its
 * postings are final. Corrections found later post in the open month.
 * Every rule that earns in that month is recomputed first.
 */
export const finalizeMonth = async (caller: Caller, monthRaw: string) => {
  await assertManage(caller);
  if (!isAdmin(caller)) throw new ServiceError("Only an admin can finalise a month", 403);
  const month = parseMonth(monthRaw);
  if (month >= monthOf(istToday())) throw new ServiceError("Only a month that has ended can be finalised", 400, { code: "MONTH_NOT_ENDED", field: "month" });
  const companyId = companyOf(caller);
  if (await isFinalized(companyId, month)) throw new ServiceError("This month is already finalised", 409, { code: "ALREADY_FINALIZED" });
  const rules: any[] = await sequelize.query(
    `SELECT "id" FROM "sales_incentive_rules" WHERE "companyId" = :companyId AND "status" <> 'draft' AND to_char("endDate", 'YYYY-MM') = :month`,
    { replacements: { companyId, month }, type: QueryTypes.SELECT }
  );
  for (const r of rules) await recomputeRule(Number(r.id), "month close check", caller.userId);
  await sequelize.query(`INSERT INTO "sales_incentive_months" ("companyId", "month", "finalizedBy") VALUES (:companyId, :month, :by) ON CONFLICT DO NOTHING`, {
    replacements: { companyId, month, by: caller.userId },
  });
  return { month, finalized: true, rulesChecked: rules.length, statement: await listStatements(caller, { month }).catch(() => null) };
};

// ── Payments ("Mark paid", migration 0080) ───────────────────────────────
// An admin / owner records what was handed over for a person's FINALISED
// month, never more than is still due. A wrong payment is reversed with a
// reason, never deleted. The ledger above is not touched.

let payoutTableOk = false;
/** True once migration 0080 is in; until then statements show no payments and recording is refused. */
const payoutsReady = async () => {
  if (payoutTableOk) return true;
  const [r]: any = await sequelize.query(`SELECT to_regclass('public.sales_incentive_payouts') IS NOT NULL AS "ok"`, { type: QueryTypes.SELECT });
  payoutTableOk = r?.ok === true;
  return payoutTableOk;
};

const canRecordPayouts = async (caller: Caller) => isAdmin(caller) && (await can(caller, "manage"));

/** Paid (not reversed) paise per person: one month, or every month when month is null. */
const paidByUser = async (companyId: number, userIds: number[], month: string | null, transaction?: Transaction) => {
  const m = new Map<number, number>();
  if (!userIds.length || !(await payoutsReady())) return m;
  const rows: any[] = await sequelize.query(
    `SELECT "userId", SUM("amountPaise")::bigint AS "paid" FROM "sales_incentive_payouts"
      WHERE "companyId" = :companyId AND "userId" IN (:userIds) AND "reversedAt" IS NULL ${month ? `AND "month" = :month` : ""}
      GROUP BY "userId"`,
    { replacements: { companyId, userIds, month }, type: QueryTypes.SELECT, transaction }
  );
  rows.forEach((r) => m.set(Number(r.userId), Number(r.paid)));
  return m;
};

const presentPayout = (p: any, names: Map<number, any>) => ({
  id: Number(p.id),
  month: p.month,
  amount: Number(p.amountPaise) / 100,
  paidOn: asDay(p.paidOn),
  method: p.method,
  reference: p.reference ?? null,
  note: p.note ?? null,
  paidBy: names.get(Number(p.paidBy)) ?? { id: Number(p.paidBy) },
  createdAt: p.createdAt,
  reversed: !!p.reversedAt,
  reversedAt: p.reversedAt ?? null,
  reversedBy: p.reversedBy ? names.get(Number(p.reversedBy)) ?? { id: Number(p.reversedBy) } : null,
  reverseReason: p.reverseReason ?? null,
});

/** A statement's payment part: the month's payments and what is due, plus the person's overall balance. */
const payoutSection = async (caller: Caller, companyId: number, userId: number, month: string, finalized: boolean, netPaise: number) => {
  if (!(await payoutsReady())) return { ready: false, canPay: false };
  const items: any[] = await sequelize.query(
    `SELECT * FROM "sales_incentive_payouts" WHERE "companyId" = :companyId AND "userId" = :userId AND "month" = :month ORDER BY "createdAt", "id"`,
    { replacements: { companyId, userId, month }, type: QueryTypes.SELECT }
  );
  const paid = items.filter((p) => !p.reversedAt).reduce((s, p) => s + Number(p.amountPaise), 0);
  // Overall: the net of every finalised month minus everything paid.
  const [all]: any = await sequelize.query(
    `SELECT COALESCE(SUM(e."deltaPaise"), 0)::bigint AS "net" FROM "sales_incentive_entries" e
      WHERE e."companyId" = :companyId AND e."userId" = :userId
        AND e."postingMonth" IN (SELECT "month" FROM "sales_incentive_months" WHERE "companyId" = :companyId)`,
    { replacements: { companyId, userId }, type: QueryTypes.SELECT }
  );
  const paidAll = (await paidByUser(companyId, [userId], null)).get(userId) ?? 0;
  const names = await people([...new Set(items.flatMap((p) => [Number(p.paidBy), Number(p.reversedBy) || 0]).filter(Boolean))]);
  return {
    ready: true,
    canPay: finalized && (await canRecordPayouts(caller)),
    status: payoutStatus(netPaise, paid),
    paid: paid / 100,
    due: (finalized ? outstandingPaise(netPaise, paid) : 0) / 100,
    items: items.map((p) => presentPayout(p, names)),
    // balance > 0: still to be paid; < 0: paid more than was finally earned (a later correction).
    overall: { earnedFinal: Number(all.net) / 100, paid: paidAll / 100, balance: (Number(all.net) - paidAll) / 100 },
  };
};

const notifyPayout = async (userId: number, title: string, body: string, extra: any) => {
  try {
    await sendNotification({ receiverId: userId, senderId: null, type: NotificationType.SALES_TARGET, title, body, data: { screen: "sales_incentive", ...extra } });
  } catch (e: any) {
    console.error(`${TAG} payout notification failed:`, e?.message || e);
  }
};

const assertPayoutsAllowed = async (caller: Caller) => {
  await assertManage(caller);
  if (!isAdmin(caller)) throw new ServiceError("Only an admin or the owner can record incentive payments", 403);
  if (!(await payoutsReady())) throw new ServiceError("Incentive payments aren't set up yet (migration 0080)", 503, { code: "PAYOUTS_NOT_READY" });
};

/** POST /incentives/payouts — records a payment for a person's finalised month (not more than is due). */
export const recordPayout = async (caller: Caller, body: any) => {
  await assertPayoutsAllowed(caller);
  const input = parsePayoutInput(body, istToday());
  const companyId = companyOf(caller);
  if (!(await peopleInScope(caller)).includes(input.userId)) throw new ServiceError("That person isn't in your company", 404);
  const row = await sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT pg_advisory_xact_lock(hashtext(:k))`, { replacements: { k: `sales_incentive_payout:${companyId}:${input.userId}` }, transaction });
    const finalized = await isFinalized(companyId, input.month, transaction);
    const [n]: any = await sequelize.query(
      `SELECT COALESCE(SUM("deltaPaise"), 0)::bigint AS "net" FROM "sales_incentive_entries" WHERE "companyId" = :companyId AND "userId" = :userId AND "postingMonth" = :month`,
      { replacements: { companyId, userId: input.userId, month: input.month }, type: QueryTypes.SELECT, transaction }
    );
    const paidPaise = (await paidByUser(companyId, [input.userId], input.month, transaction)).get(input.userId) ?? 0;
    assertPayable({ finalized, netPaise: Number(n.net), paidPaise, amountPaise: input.amountPaise });
    const [r]: any = await sequelize.query(
      `INSERT INTO "sales_incentive_payouts" ("companyId", "userId", "month", "amountPaise", "paidOn", "method", "reference", "note", "paidBy")
       VALUES (:companyId, :userId, :month, :amountPaise, :paidOn, :method, :reference, :note, :paidBy) RETURNING *`,
      { replacements: { companyId, ...input, paidBy: caller.userId }, type: QueryTypes.SELECT, transaction }
    );
    return r;
  });
  console.log(`${TAG} payout #${row.id}: ${rupees(input.amountPaise)} to user ${input.userId} for ${input.month} by ${caller.userId}`);
  await notifyPayout(input.userId, "Incentive paid",
    `${rupees(input.amountPaise)} of your ${monthName(input.month)} incentive was paid (${METHOD_LABEL[input.method as PayoutMethod]}) on ${dayName(input.paidOn)}.`,
    { kind: "incentive_paid", month: input.month, payoutId: Number(row.id), amount: input.amountPaise / 100 });
  return getStatement(caller, { month: input.month, userId: input.userId });
};

/** POST /incentives/payouts/:id/reverse — marks a wrong payment reversed (kept, with the reason). */
export const reversePayout = async (caller: Caller, id: number, body: any) => {
  await assertPayoutsAllowed(caller);
  const reason = parseReverseReason(body);
  const companyId = companyOf(caller);
  const scope = await peopleInScope(caller);
  const row = await sequelize.transaction(async (transaction) => {
    const [p]: any = await sequelize.query(`SELECT * FROM "sales_incentive_payouts" WHERE "id" = :id AND "companyId" = :companyId FOR UPDATE`, {
      replacements: { id, companyId }, type: QueryTypes.SELECT, transaction,
    });
    if (!p || !scope.includes(Number(p.userId))) throw new ServiceError("Payment not found", 404);
    if (p.reversedAt) throw new ServiceError("This payment is already reversed", 409, { code: "ALREADY_REVERSED" });
    const [r]: any = await sequelize.query(
      `UPDATE "sales_incentive_payouts" SET "reversedAt" = NOW(), "reversedBy" = :by, "reverseReason" = :reason WHERE "id" = :id RETURNING *`,
      { replacements: { id, by: caller.userId, reason }, type: QueryTypes.SELECT, transaction }
    );
    return r;
  });
  const amountPaise = Number(row.amountPaise);
  console.log(`${TAG} payout #${row.id} reversed by ${caller.userId}: ${reason}`);
  await notifyPayout(Number(row.userId), "Incentive payment reversed",
    `The ${rupees(amountPaise)} payment of your ${monthName(row.month)} incentive (${dayName(asDay(row.paidOn))}) was reversed: ${reason}`,
    { kind: "incentive_payment_reversed", month: row.month, payoutId: Number(row.id), amount: amountPaise / 100 });
  return getStatement(caller, { month: row.month, userId: Number(row.userId) });
};
