import cron from "node-cron";
import { QueryTypes } from "sequelize";
import { sequelize, Quotations } from "../../config/dbConnection";
import { sendNotification, emitToUser } from "../../config/notificationService";
import { orderNet, productContribution } from "./salesTarget.math";
import { productIdsOf } from "./salesTarget.service";
import { incentivesOnOrder, sweepIncentives, runIncentiveClosures } from "./salesTarget.incentives";
import { NotificationType } from "../../app/model/Notification";
import { getDirectCreator, getManagersAbove } from "../shared/userHierarchy";
import { orderNetSql as orderValueSql } from "../shared/saleOrderValue"; // net, pre-GST (see saleOrderValue)
import { computeProgress, istToday } from "./salesTarget.rules";
import {
  ELIGIBLE_ORDER_SQL, TargetRow, achievementsOf, afterWrite, assigneeIdOf, loadTargets, normalizeRow, targetOwnerSource,
} from "./salesTarget.service";

// ============================================================
// Sales Target — contribution ledger, recalculation and notifications.
//
// recalculateTarget(id) is IDEMPOTENT: it reads the qualifying sale orders
// (the same ELIGIBLE_ORDER_SQL every report uses) and makes
// sales_target_orders match them:
//   - a qualifying order not in the ledger      → credited (inserted)
//   - a reversed order that qualifies again     → re-credited
//   - a credited order whose value changed      → amount updated
//   - a credited order that no longer qualifies → reversed (reversedAt set;
//     cancelled / rejected / moved out of the period / owner changed)
// UNIQUE (targetId, quotationId) means an order can never be credited twice,
// however often (or concurrently — an advisory lock serialises a target) it
// runs. The ledger is an audit of contributions; totals are always read from
// the sale orders themselves.
//
// Triggers: a sale order is created / changes status (Quotations hooks, run
// after the transaction commits), a target is created / edited, and a
// 30-minute sweep of active targets (catches raw-SQL writes such as Tally
// sync). A daily job sends period-ending reminders (and optional at-risk
// alerts). Every notification is recorded in sales_target_notifications so
// it is sent at most once.
// ============================================================

const TAG = "[sales-target]";

const notifyOnce = async (targetId: number, userId: number, kind: string, key: string): Promise<boolean> => {
  const rows: any[] = await sequelize.query(
    `INSERT INTO "sales_target_notifications" ("targetId", "userId", "kind", "key") VALUES (:targetId, :userId, :kind, :key)
     ON CONFLICT ("targetId", "userId", "kind", "key") DO NOTHING RETURNING "id"`,
    { replacements: { targetId, userId, kind, key }, type: QueryTypes.SELECT }
  );
  return rows.length > 0;
};

const money = (n: number | null) => (n === null ? "" : `₹${Math.round(n).toLocaleString("en-IN")}`);

const describe = (t: TargetRow) => {
  const parts = [t.targetAmount !== null ? money(t.targetAmount) : null, t.targetOrderCount !== null ? `${t.targetOrderCount} orders` : null].filter(Boolean);
  return `${parts.join(" + ")} (${t.startDate} to ${t.endDate})`;
};

const send = async (t: TargetRow, receiverId: number, kind: string, key: string, title: string, body: string, senderId: number | null = null) => {
  try {
    if (!(await notifyOnce(t.id, receiverId, kind, key))) return false;
    await sendNotification({ receiverId, senderId, type: NotificationType.SALES_TARGET, title, body, data: { kind, targetId: t.id, screen: "sales_target" } });
    return true;
  } catch (e: any) {
    console.error(`${TAG} notify ${kind} failed:`, e?.message || e);
    return false;
  }
};

/** Assigned / updated: the employee, or the manager of a team target. Key = target version (updatedAt), so each change notifies once. */
const notifyChange = async (kind: "assigned" | "updated", ids: number[], actorId: number) => {
  for (const t of await loadTargets(ids)) {
    const who = assigneeIdOf(t);
    if (!who || who === actorId) continue;
    const forTeam = t.assignmentType === "team" ? " for your team" : "";
    // A team target the manager splits asks them to; a share says it is one.
    const extra = t.distribution === "manager" && kind === "assigned" ? " Decide how much each team member does." : t.parentTargetId ? " (your share of the team target)" : "";
    await send(
      t, who, kind, `${kind}:${new Date(t.updatedAt).getTime()}`,
      kind === "assigned" ? `New Sales Target${forTeam}` : `Your Sales Target was updated`,
      `${t.name}: ${describe(t)}${extra}`,
      actorId
    );
  }
};

/** A manager gave part of their own target to their team: tell whoever set it (usually the admin). */
const notifyHandedOff = async (targetId: number, actorId: number, members: number, given: { amount: number | null; orders: number | null }) => {
  const [t] = await loadTargets([targetId]);
  if (!t || !t.createdBy || t.createdBy === actorId) return;
  const what = [given.amount !== null ? money(given.amount) : null, given.orders !== null ? `${given.orders} orders` : null].filter(Boolean).join(" + ");
  const name = await nameOf(actorId);
  await send(
    t, t.createdBy, "handed_off", `handed_off:${new Date(t.updatedAt).getTime()}`,
    "Sales target shared with the team",
    `${name} gave ${what} of "${t.name}" to ${members} team member${members === 1 ? "" : "s"}. Their own target is now ${describe(t)}.`,
    actorId
  );
};

/** Achieved: the assignee, their manager, and whoever set the target — each once. */
const notifyAchieved = async (t: TargetRow) => {
  const who = assigneeIdOf(t);
  await send(t, who, "achieved", "achieved", "Target achieved 🎉", `You reached your target "${t.name}" (${describe(t)}).`);
  const mgr = t.assignmentType === "employee" ? await getDirectCreator(who) : null;
  const name = await nameOf(who);
  if (mgr && mgr.role === "manager") {
    await send(t, mgr.id, "team_achieved", "achieved", "Team member achieved a target", `${name} reached "${t.name}".`);
  }
  if (t.createdBy !== who && t.createdBy !== mgr?.id) {
    await send(t, t.createdBy, "creator_achieved", "achieved", "Sales target achieved", `${t.assignmentType === "team" ? `${name}'s team` : name} reached "${t.name}".`);
  }
};

const nameOf = async (id: number) => {
  const [u]: any[] = await sequelize.query(`SELECT "firstName", "lastName", "email" FROM "users" WHERE "id" = :id`, { replacements: { id }, type: QueryTypes.SELECT });
  return [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "Someone";
};

// ── Recalculation ────────────────────────────────────────────────────────

export const recalculateTarget = async (targetId: number): Promise<{ credited: number; reversed: number; updated: number } | null> => {
  const result = await sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT pg_advisory_xact_lock(hashtext(:k))`, { replacements: { k: `sales_target_recalc:${targetId}` }, transaction });
    const [target] = await loadTargets([targetId], transaction);
    if (!target) return null;

    // Orders that qualify now (none for a cancelled target: everything is reversed).
    let eligible: { id: number; owner: number; amount: number }[] = [];
    if (target.status === "active") {
      const replacements: Record<string, any> = {};
      const source = await targetOwnerSource([target], replacements);
      if (source) {
        const product = target.scope === "product";
        const rows: any[] = await sequelize.query(
          `SELECT DISTINCT ON (q."id") q."id", q."userId" AS "owner", ${orderValueSql("q")}::float AS "amount"${product ? `, q."quotation"::text AS "doc"` : ""}
             FROM ${source} JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL}`,
          { replacements, type: QueryTypes.SELECT, transaction }
        );
        // A product target credits only the matching lines' net (orders without a matching line don't count).
        const ids = product ? productIdsOf(target) : null;
        eligible = rows
          .map((r) => {
            if (!ids) return { id: Number(r.id), owner: Number(r.owner), amount: Math.round((Number(r.amount) || 0) * 100) / 100 };
            const c = productContribution(orderNet(JSON.parse(r.doc || "{}")), ids);
            return c.counts ? { id: Number(r.id), owner: Number(r.owner), amount: c.netPaise / 100 } : null;
          })
          .filter((e): e is { id: number; owner: number; amount: number } => e !== null);
      }
    }
    const ledger: any[] = await sequelize.query(
      `SELECT "quotationId", "creditedAmount", "reversedAt", "employeeId" FROM "sales_target_orders" WHERE "targetId" = :targetId`,
      { replacements: { targetId }, type: QueryTypes.SELECT, transaction }
    );
    const byId = new Map(ledger.map((l) => [Number(l.quotationId), l]));
    const eligibleIds = new Set(eligible.map((e) => e.id));

    let credited = 0;
    let updated = 0;
    for (const e of eligible) {
      const l = byId.get(e.id);
      if (l && l.reversedAt === null && Number(l.creditedAmount) === e.amount && Number(l.employeeId) === e.owner) continue;
      await sequelize.query(
        `INSERT INTO "sales_target_orders" ("targetId", "quotationId", "employeeId", "creditedAmount")
         VALUES (:targetId, :quotationId, :employeeId, :amount)
         ON CONFLICT ("targetId", "quotationId") DO UPDATE
           SET "creditedAmount" = EXCLUDED."creditedAmount", "employeeId" = EXCLUDED."employeeId",
               "creditedAt" = CASE WHEN "sales_target_orders"."reversedAt" IS NOT NULL THEN NOW() ELSE "sales_target_orders"."creditedAt" END,
               "reversedAt" = NULL, "reverseReason" = NULL, "updatedAt" = NOW()`,
        { replacements: { targetId, quotationId: e.id, employeeId: e.owner, amount: e.amount }, transaction }
      );
      if (!l || l.reversedAt !== null) credited++;
      else updated++;
    }
    const toReverse = ledger.filter((l) => l.reversedAt === null && !eligibleIds.has(Number(l.quotationId))).map((l) => Number(l.quotationId));
    if (toReverse.length) {
      await sequelize.query(
        `UPDATE "sales_target_orders" so
            SET "reversedAt" = NOW(), "updatedAt" = NOW(),
                "reverseReason" = CASE
                  WHEN :cancelled THEN 'target_cancelled'
                  WHEN q."id" IS NULL THEN 'order_deleted'
                  WHEN q."status" IN ('cancelled', 'rejected', 'deleted') THEN 'order_' || q."status"
                  ELSE 'no_longer_in_period_or_owner' END
           FROM "sales_target_orders" s2
           LEFT JOIN "quotations" q ON q."id" = s2."quotationId"
          WHERE so."id" = s2."id" AND so."targetId" = :targetId AND so."quotationId" IN (:ids)`,
        { replacements: { targetId, ids: toReverse, cancelled: target.status !== "active" }, transaction }
      );
    }
    return { target, credited, reversed: toReverse.length, updated };
  });
  if (!result) return null;

  const { target, ...counts } = result;
  if (counts.credited || counts.reversed || counts.updated) {
    emitToUser(assigneeIdOf(target), "sales_target_updated", { targetId, at: new Date().toISOString() });
  }
  if (target.status === "active") {
    const ach = (await achievementsOf([target])).get(target.id)!;
    if (computeProgress(target, ach).status === "achieved") await notifyAchieved(target);
  }
  return counts;
};

// Coalesces bursts (a bulk import touching 200 orders → each target once).
const pending = new Set<number>();
let flushTimer: NodeJS.Timeout | null = null;
export const scheduleRecalc = (ids: number[]) => {
  ids.forEach((id) => pending.add(Number(id)));
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    const batch = Array.from(pending);
    pending.clear();
    for (const id of batch) {
      try {
        await recalculateTarget(id);
      } catch (e: any) {
        console.error(`${TAG} recalc ${id} failed:`, e?.message || e);
      }
    }
  }, 300);
};

/** Targets an order can count for (or used to): by owner, team and date, plus any ledger row. */
const targetsForOrder = async (order: any): Promise<number[]> => {
  const userId = Number(order?.userId);
  const companyId = Number(order?.companyId);
  const ids = new Set<number>();
  if (order?.id) {
    const rows: any[] = await sequelize.query(`SELECT DISTINCT "targetId" FROM "sales_target_orders" WHERE "quotationId" = :id`, {
      replacements: { id: Number(order.id) }, type: QueryTypes.SELECT,
    });
    rows.forEach((r) => ids.add(Number(r.targetId)));
  }
  if (userId && companyId) {
    const managers = await getManagersAbove(userId);
    const rows: any[] = await sequelize.query(
      `SELECT "id" FROM "sales_targets"
        WHERE "companyId" = :companyId AND "status" = 'active'
          -- the order's own period, and today's (a late cancellation comes off the running target)
          AND ((:day)::date BETWEEN "startDate" AND "endDate" OR (:today)::date BETWEEN "startDate" AND "endDate")
          AND ("employeeId" = :userId OR "teamManagerId" IN (:teamIds))`,
      {
        replacements: { companyId, userId, teamIds: [userId, ...managers], day: istToday(order?.createdAt ? new Date(order.createdAt) : new Date()), today: istToday() },
        type: QueryTypes.SELECT,
      }
    );
    rows.forEach((r) => ids.add(Number(r.id)));
  }
  return Array.from(ids);
};

const onOrderChange = (order: any, options: any) => {
  const run = () =>
    targetsForOrder(order)
      .then((ids) => ids.length && scheduleRecalc(ids))
      .catch((e) => console.error(`${TAG} order hook failed:`, e?.message || e))
      // Incentives: the owner's published rules covering the order's day (cancellations post only the difference).
      .then(() => incentivesOnOrder(order))
      .catch((e) => console.error(`${TAG} incentive hook failed:`, e?.message || e));
  // Only after the order's own transaction commits — a rolled-back order never counts.
  if (options?.transaction?.afterCommit) options.transaction.afterCommit(run);
  else run();
};

let hooked = false;
/** Wires the module in: sale order hooks, write hooks and the cron jobs. Call once at startup. */
export const initSalesTargets = () => {
  if (hooked) return;
  hooked = true;
  afterWrite.recalc = scheduleRecalc;
  afterWrite.notify = (kind, ids, actorId) => {
    notifyChange(kind, ids, actorId).catch((e) => console.error(`${TAG} notify failed:`, e?.message || e));
  };
  afterWrite.handedOff = (targetId, actorId, members, given) => {
    notifyHandedOff(targetId, actorId, members, given).catch((e) => console.error(`${TAG} hand-off notify failed:`, e?.message || e));
  };
  (Quotations as any).addHook("afterCreate", "salesTargetCreate", onOrderChange);
  (Quotations as any).addHook("afterUpdate", "salesTargetUpdate", onOrderChange);
  (Quotations as any).addHook("afterDestroy", "salesTargetDestroy", onOrderChange);

  if (process.env.SALES_TARGET_CRON === "false") return;
  // Sweep: keeps the ledger right even for writes that bypass the model hooks.
  cron.schedule("*/30 * * * *", () => sweep().catch((e) => console.error(`${TAG} sweep failed:`, e?.message || e)), { timezone: "Asia/Kolkata" });
  // Daily 10:00 IST: period-ending reminders (+ optional at-risk alerts).
  // Incentive ledger check (missed hooks) every 30 min, offset from the target sweep.
  cron.schedule("15,45 * * * *", () => sweepIncentives().catch((e) => console.error(`${TAG} incentive sweep failed:`, e?.message || e)), { timezone: "Asia/Kolkata" });
  // 00:05 IST: targets and incentive rules that ended yesterday → final result (TARGET_ENDED).
  cron.schedule("5 0 * * *", () => {
    runTargetClosures().catch((e) => console.error(`${TAG} target closures failed:`, e?.message || e));
    runIncentiveClosures().catch((e) => console.error(`${TAG} incentive closures failed:`, e?.message || e));
  }, { timezone: "Asia/Kolkata" });
  cron.schedule("0 10 * * *", () => runReminders().catch((e) => console.error(`${TAG} reminders failed:`, e?.message || e)), { timezone: "Asia/Kolkata" });
};

/** Recalculates every active target whose period is running or ended within the last 7 days. */
export const sweep = async () => {
  const rows: any[] = await sequelize.query(
    `SELECT "id" FROM "sales_targets" WHERE "status" = 'active' AND "startDate" <= :today AND "endDate" >= (:today)::date - 7`,
    { replacements: { today: istToday() }, type: QueryTypes.SELECT }
  );
  for (const r of rows) {
    try {
      await recalculateTarget(Number(r.id));
    } catch (e: any) {
      console.error(`${TAG} sweep ${r.id}:`, e?.message || e);
    }
  }
  return rows.length;
};

/**
 * 00:05 IST: every target that ended yesterday — final outcome (ACHIEVED /
 * MISSED) to the assignee (kind TARGET_ENDED, once per target).
 */
export const runTargetClosures = async (today = istToday()) => {
  const y = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const rows: any[] = await sequelize.query(`SELECT * FROM "sales_targets" WHERE "status" = 'active' AND "endDate" = :y`, { replacements: { y }, type: QueryTypes.SELECT });
  const targets = rows.map(normalizeRow);
  for (const t of targets) await recalculateTarget(t.id).catch(() => null);
  const ach = await achievementsOf(targets);
  let sent = 0;
  for (const t of targets) {
    const p = computeProgress(t, ach.get(t.id)!, today);
    const got = [p.amountPercent !== null ? `${money(p.achievedAmount)} of ${money(t.targetAmount)}` : null, p.orderPercent !== null ? `${p.achievedOrders} of ${t.targetOrderCount} orders` : null,
      p.quantityPercent !== null ? `${p.achievedQuantity} of ${t.targetQuantity} ${t.quantityUnit ?? "units"}` : null].filter(Boolean).join(", ");
    const title = p.outcome === "ACHIEVED" ? "Sales target achieved" : "Sales target ended";
    const body = `"${t.name}" ended: ${got} (${p.progressPercent}%). ${p.outcome === "ACHIEVED" ? "Well done!" : "Target missed."}`;
    if (await send(t, assigneeIdOf(t), "TARGET_ENDED", t.endDate, title, body)) sent++;
  }
  return { ended: targets.length, sent };
};

export const REMINDER_DAYS = Math.max(1, Number(process.env.SALES_TARGET_REMINDER_DAYS) || 3);

/** Reminders for targets ending within REMINDER_DAYS (once per target); at-risk alerts to managers once a week if enabled. */
export const runReminders = async (today = istToday()) => {
  const rows: any[] = await sequelize.query(
    `SELECT * FROM "sales_targets" WHERE "status" = 'active' AND "startDate" <= :today AND "endDate" >= :today AND "endDate" <= (:today)::date + :days`,
    { replacements: { today, days: REMINDER_DAYS - 1 }, type: QueryTypes.SELECT }
  );
  const targets = rows.map(normalizeRow);
  const ach = await achievementsOf(targets);
  let reminded = 0;
  for (const t of targets) {
    const p = computeProgress(t, ach.get(t.id)!, today);
    if (p.status === "achieved") continue;
    const left = [p.remainingAmount ? `${money(p.remainingAmount)} to go` : null, p.remainingOrders ? `${p.remainingOrders} orders to go` : null].filter(Boolean).join(", ");
    if (await send(t, assigneeIdOf(t), "reminder", t.endDate, "Sales target ends soon",
      `"${t.name}" ends in ${p.daysRemaining} day${p.daysRemaining === 1 ? "" : "s"}. ${left}.`)) reminded++;
  }

  let atRisk = 0;
  if (process.env.SALES_TARGET_AT_RISK_ALERTS === "true") {
    const running: any[] = await sequelize.query(
      `SELECT * FROM "sales_targets" WHERE "status" = 'active' AND "assignmentType" = 'employee' AND "startDate" <= :today AND "endDate" >= :today`,
      { replacements: { today }, type: QueryTypes.SELECT }
    );
    const list = running.map(normalizeRow);
    const a2 = await achievementsOf(list);
    const week = `${today.slice(0, 4)}-W${Math.ceil(((Date.parse(today) - Date.parse(`${today.slice(0, 4)}-01-01`)) / 86400000 + 1) / 7)}`;
    for (const t of list) {
      if (computeProgress(t, a2.get(t.id)!, today).status !== "at_risk") continue;
      const mgr = await getDirectCreator(t.employeeId!);
      if (mgr?.role !== "manager") continue;
      if (await send(t, mgr.id, "at_risk", week, "Team member at risk", `${await nameOf(t.employeeId!)} is behind on "${t.name}".`)) atRisk++;
    }
  }
  return { reminded, atRisk };
};
