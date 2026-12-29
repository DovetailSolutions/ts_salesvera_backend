import ExcelJS from "exceljs";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../config/dbConnection";
import { userHasPermission } from "../../config/checkPermission";
import { ServiceError } from "../shared/serviceError";
import { orderNetSql as orderValueSql } from "../shared/saleOrderValue"; // net, pre-GST (see saleOrderValue)
import { daysInclusive, istToday, periodLabelOf } from "./salesTarget.rules";
import { byBiggestGap, parseBoardSort, sortBoard, targetMismatch } from "./salesTarget.dashboard.rules";
import { OrderFacts, orderFactsOf } from "./salesTarget.orderFacts";
import {
  Caller, CLOSED_DAY_SQL, DEDUCTED_ORDER_SQL, ELIGIBLE_ORDER_SQL, ListFilters, ORDER_DAY_SQL, SALES_DEFINITION, TargetRow, companyOf, findTargets, fullName, isEmployee, isManager,
  parseFilters, serialize, targetOwnerSource,
} from "./salesTarget.service";

// ============================================================
// Sales Target — dashboards, team performance, reports and Excel export.
//
// NO DOUBLE COUNTING: company / team totals add up EMPLOYEE targets of ONE
// period type (monthly by default; the period filter picks it — a quarter
// → quarterly, a year → yearly). One person can't hold two overlapping
// targets of one period type, so every sale counts at most once in a total.
// Team targets (which overlap their members' targets) are reported beside
// the totals, never added into them.
// ============================================================

type Row = Awaited<ReturnType<typeof serialize>>[number];

const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (a: number, b: number) => (b > 0 ? round2((a / b) * 100) : null);

const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const monthsOf = (from: string, to: string) => {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const endKey = to.slice(0, 7);
  for (let i = 0; i < 60; i++) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    out.push(key);
    if (key >= endKey) break;
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
};
const monthEnd = (key: string) => {
  const [y, m] = key.split("-").map(Number);
  return `${key}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
};

/** Dashboard window: the period filter, else the current month. Period type follows the window unless given. */
const windowOf = (query: any) => {
  const f = parseFilters(query);
  const today = istToday();
  let from = f.from;
  let to = f.to;
  const p = String(query?.period ?? "").toUpperCase();
  let derivedType = "monthly";
  if (/^\d{4}-W\d{1,2}$/.test(p)) derivedType = "weekly";
  else if (/^(FY)?\d{4}-Q[1-4]$/.test(p)) derivedType = "quarterly";
  else if (/^\d{4}$/.test(p)) derivedType = "yearly";
  else if (/^(FY)?\d{4}-H[12]$/.test(p)) derivedType = "half_yearly";
  else if (/^FY\d{4}$/.test(p)) derivedType = "annual";
  else if (/^\d{4}-\d{2}-\d{2}$/.test(p)) derivedType = "daily";
  if (!from || !to) {
    from = from ?? `${today.slice(0, 7)}-01`;
    to = to ?? monthEnd(today.slice(0, 7));
  }
  const periodType = f.periodType ?? derivedType;
  const days = daysInclusive(from, to);
  // Previous window: the same calendar unit before (month / quarter / year), else the same number of days before.
  let prevFrom: string;
  let prevTo: string;
  if (/^\d{4}-\d{2}$/.test(p) || (!p && !query?.from)) {
    const key = from.slice(0, 7);
    const [y, m] = key.split("-").map(Number);
    const pk = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
    prevFrom = `${pk}-01`;
    prevTo = monthEnd(pk);
  } else if (/^\d{4}-W\d{1,2}$/.test(p)) {
    // The week before (Monday to Sunday).
    prevTo = shiftDay(from, -1);
    prevFrom = shiftDay(from, -7);
  } else if (/^(FY)?\d{4}-Q[1-4]$/.test(p)) {
    // The quarter before: the day before this quarter starts ends it; it starts two months earlier.
    prevTo = shiftDay(from, -1);
    const [y, m] = prevTo.slice(0, 7).split("-").map(Number);
    prevFrom = `${y}-${String(m - 2).padStart(2, "0")}-01`;
  } else if (/^\d{4}$/.test(p)) {
    prevFrom = `${Number(p) - 1}-01-01`;
    prevTo = `${Number(p) - 1}-12-31`;
  } else {
    prevTo = shiftDay(from, -1);
    prevFrom = shiftDay(prevTo, -(days - 1));
  }
  return { f: { ...f, from, to, periodType, assignmentType: "employee" as const }, from, to, periodType, prevFrom, prevTo, today, label: periodLabelOf(periodType, from, to) };
};

const sumRows = (rows: Row[]) => {
  const t = rows.reduce(
    (a, r) => {
      a.targetAmount += r.targetAmount ?? 0;
      a.achievedAmount += r.targetAmount !== null ? r.achievedAmount : 0;
      a.remainingAmount += r.remainingAmount ?? 0;
      a.targetOrders += r.targetOrderCount ?? 0;
      a.completedOrders += r.targetOrderCount !== null ? r.achievedOrders : 0;
      a.allSales += r.achievedAmount;
      a.allOrders += r.achievedOrders;
      a.status[r.progressStatus] = (a.status[r.progressStatus] ?? 0) + 1;
      return a;
    },
    { targetAmount: 0, achievedAmount: 0, remainingAmount: 0, targetOrders: 0, completedOrders: 0, allSales: 0, allOrders: 0, status: {} as Record<string, number> }
  );
  return {
    targets: rows.length,
    targetAmount: round2(t.targetAmount),
    achievedAmount: round2(t.achievedAmount),
    remainingAmount: round2(t.remainingAmount),
    achievementPercent: pct(t.achievedAmount, t.targetAmount),
    targetOrders: t.targetOrders,
    completedOrders: t.completedOrders,
    remainingOrders: Math.max(0, t.targetOrders - t.completedOrders),
    orderPercent: pct(t.completedOrders, t.targetOrders),
    salesAmount: round2(t.allSales), // all credited sales of these targets (incl. order-count-only targets)
    salesOrders: t.allOrders,
    achievedCount: t.status.achieved ?? 0,
    onTrackCount: t.status.on_track ?? 0,
    inProgressCount: t.status.in_progress ?? 0,
    atRiskCount: t.status.at_risk ?? 0,
    overdueCount: t.status.overdue ?? 0,
    notStartedCount: t.status.not_started ?? 0,
    statusCounts: t.status,
  };
};

/**
 * Order events of a set of targets inside a window, deduped per order (charts,
 * top orders, activity, export): credited orders by order date (+amount), and
 * late cancellations taken off a target by cancellation date (−amount,
 * deducted: true).
 */
const creditedOrders = async (targets: TargetRow[], from: string, to: string, limit?: number) => {
  const replacements: Record<string, any> = { wFrom: from, wTo: to };
  const source = await targetOwnerSource(targets, replacements);
  if (!source) return [];
  const cols = `q."id", q."quotationNumber", q."customerName", q."userId", ${orderValueSql("q")}::float AS "value", u."firstName", u."lastName", u."email"`;
  const rows: any[] = await sequelize.query(
    `SELECT * FROM (
       SELECT DISTINCT ON (q."id") ${cols}, ${ORDER_DAY_SQL} AS "eventDate", 1 AS "sign"
         FROM ${source} JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL} JOIN "users" u ON u."id" = q."userId"
        WHERE ${ORDER_DAY_SQL} BETWEEN :wFrom AND :wTo
        ORDER BY q."id"
     ) c
     UNION ALL
     SELECT * FROM (
       SELECT DISTINCT ON (q."id") ${cols}, ${CLOSED_DAY_SQL} AS "eventDate", -1 AS "sign"
         FROM ${source} JOIN "quotations" q ON ${DEDUCTED_ORDER_SQL} JOIN "users" u ON u."id" = q."userId"
        WHERE ${CLOSED_DAY_SQL} BETWEEN :wFrom AND :wTo
        ORDER BY q."id"
     ) d`,
    { replacements, type: QueryTypes.SELECT }
  );
  const list = rows.map((r) => ({
    id: Number(r.id), number: r.quotationNumber, customerName: r.customerName,
    orderDate: r.eventDate instanceof Date ? r.eventDate.toISOString().slice(0, 10) : String(r.eventDate).slice(0, 10),
    amount: round2((Number(r.value) || 0) * Number(r.sign)), deducted: Number(r.sign) < 0,
    owner: { id: Number(r.userId), name: fullName(r) },
  }));
  list.sort((a, b) => b.amount - a.amount || b.id - a.id);
  return limit ? list.slice(0, limit) : list;
};

const bucketOf = (day: string, group: string) => {
  if (group === "month") return day.slice(0, 7);
  if (group === "week") {
    const d = new Date(`${day}T00:00:00Z`);
    const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
    return shiftDay(day, -dow);
  }
  return day;
};

const leaderboardOf = (rows: Row[], facts?: Map<number, OrderFacts>) =>
  rows
    .slice()
    .sort((a, b) => b.achievedAmount - a.achievedAmount || b.achievedOrders - a.achievedOrders || (b.progressPercent ?? 0) - (a.progressPercent ?? 0))
    .map((r, i) => ({
      rank: i + 1,
      targetId: r.id,
      employee: r.employee,
      ordersClosed: r.achievedOrders,
      revenue: r.achievedAmount,
      targetAmount: r.targetAmount,
      targetOrderCount: r.targetOrderCount,
      amountPercent: r.amountPercent,
      orderPercent: r.orderPercent,
      progressPercent: r.progressPercent,
      status: r.progressStatus,
      statusLabel: r.statusLabel,
      expectedPercent: r.expectedPercent,
      remainingAmount: r.remainingAmount,
      remainingOrders: r.remainingOrders,
      daysRemaining: r.daysRemaining,
      requiredDaily: r.pace?.metric === "amount" ? r.pace.requiredDaily : null, // ₹ a day still needed
      requiredOrdersDaily: r.pace?.metric === "orders" ? r.pace.requiredDaily : null,
      ...(facts ? facts.get(r.id) : {}),
    }));

/** Groups employee targets under each person's manager (or "Reporting to admin"). */
const teamsOf = async (rows: Row[], teamTargets: Row[]) => {
  const groups = new Map<string, { managerId: number | null; name: string; rows: Row[] }>();
  // Who created (reports to) each employee, in one query for the whole board
  // instead of two lookups per employee.
  const empIds = Array.from(new Set(rows.filter((r) => r.employee?.id && r.employee?.role !== "manager").map((r) => Number(r.employee!.id))));
  const creatorOf = new Map<number, any>();
  if (empIds.length) {
    const found: any[] = await sequelize.query(
      `SELECT DISTINCT ON (uc."user_id") uc."user_id" AS "userId", c."id", c."role", c."firstName", c."lastName", c."email"
         FROM "UserCreators" uc JOIN "users" c ON c."id" = uc."created_by_user_id"
        WHERE uc."user_id" IN (:ids)
        ORDER BY uc."user_id", uc."createdAt"`,
      { replacements: { ids: empIds }, type: QueryTypes.SELECT }
    );
    found.forEach((c) => creatorOf.set(Number(c.userId), c));
  }
  for (const r of rows) {
    const empId = r.employee?.id;
    if (!empId) continue;
    let key = "none";
    let managerId: number | null = null;
    let name = "Reporting to admin";
    if (r.employee?.role === "manager") {
      key = `m${empId}`; managerId = empId; name = `${r.employee.name}'s team`;
    } else {
      const c = creatorOf.get(Number(empId));
      if (c?.role === "manager") {
        key = `m${c.id}`; managerId = Number(c.id); name = `${fullName(c)}'s team`;
      }
    }
    const g = groups.get(key) ?? { managerId, name, rows: [] };
    g.rows.push(r);
    groups.set(key, g);
  }
  return Array.from(groups.values()).map((g) => {
    const s = sumRows(g.rows);
    const teamTarget = teamTargets.find((t) => t.team?.manager?.id === g.managerId) ?? null;
    return {
      managerId: g.managerId,
      name: g.name,
      members: g.rows.length,
      ...s,
      teamTarget: teamTarget && {
        id: teamTarget.id, name: teamTarget.name, targetAmount: teamTarget.targetAmount, targetOrderCount: teamTarget.targetOrderCount,
        achievedAmount: teamTarget.achievedAmount, achievedOrders: teamTarget.achievedOrders, amountPercent: teamTarget.amountPercent,
        orderPercent: teamTarget.orderPercent, status: teamTarget.progressStatus, statusLabel: teamTarget.statusLabel,
      },
    };
  }).sort((a, b) => b.achievedAmount - a.achievedAmount);
};

const recentActivity = async (caller: Caller, targetIds: number[], orders: any[]) => {
  const items: { at: string; kind: string; text: string; amount?: number; targetId?: number; userId?: number; by?: string }[] = [];
  if (targetIds.length) {
    const [hist, ach]: [any[], any[]] = await Promise.all([sequelize.query(
      `SELECT h."action", h."changedAt", t."id" AS "targetId", h."changedBy", t."name", u."firstName", u."lastName", u."email"
         FROM "sales_target_history" h JOIN "sales_targets" t ON t."id" = h."targetId"
         LEFT JOIN "users" u ON u."id" = h."changedBy"
        WHERE h."targetId" IN (:ids) ORDER BY h."changedAt" DESC LIMIT 10`,
      { replacements: { ids: targetIds }, type: QueryTypes.SELECT }
    ), sequelize.query(
      `SELECT DISTINCT ON (n."targetId") n."sentAt", t."id" AS "targetId", u."id" AS "userId", t."name", u."firstName", u."lastName", u."email"
         FROM "sales_target_notifications" n JOIN "sales_targets" t ON t."id" = n."targetId"
         JOIN "users" u ON u."id" = COALESCE(t."employeeId", t."teamManagerId")
        WHERE n."targetId" IN (:ids) AND n."kind" = 'achieved' ORDER BY n."targetId", n."sentAt" DESC`,
      { replacements: { ids: targetIds }, type: QueryTypes.SELECT }
    )]) as any;
    const verb: Record<string, string> = { CREATED: "set", UPDATED: "updated", PERIOD_CHANGED: "changed the period of", REASSIGNED: "reassigned", CANCELLED: "cancelled" };
    hist.forEach((h) => items.push({ at: new Date(h.changedAt).toISOString(), kind: "target", text: `${fullName(h)} ${verb[h.action] ?? "changed"} the target "${h.name}"`, targetId: Number(h.targetId), userId: h.changedBy ? Number(h.changedBy) : undefined, by: fullName(h) }));
    ach.forEach((a) => items.push({ at: new Date(a.sentAt).toISOString(), kind: "achieved", text: `${fullName(a)} achieved "${a.name}"`, targetId: Number(a.targetId), userId: Number(a.userId), by: fullName(a) }));
  }
  orders.slice().sort((a, b) => (b.orderDate > a.orderDate ? 1 : -1)).slice(0, 10)
    .forEach((o) => items.push(o.deducted
      ? { at: `${o.orderDate}T12:00:00.000Z`, kind: "cancellation", text: `${o.owner.name}'s ${o.number || "order"} was cancelled after its period ended — taken off the current target`, amount: o.amount, userId: o.owner.id, by: o.owner.name }
      : { at: `${o.orderDate}T12:00:00.000Z`, kind: "order", text: `${o.owner.name} closed ${o.number || "an order"} for ${o.customerName || "a customer"}`, amount: o.amount, userId: o.owner.id, by: o.owner.name }));
  void caller;
  return items.sort((a, b) => (b.at > a.at ? 1 : -1)).slice(0, 10);
};

/** GET /sales-targets/dashboard — admin: company · manager: their team · employee: themselves. */
export const getDashboard = async (caller: Caller, query: any) => {
  const w = windowOf(query);
  const group = ["day", "week", "month"].includes(String(query?.group)) ? String(query.group) : daysInclusive(w.from, w.to) > 92 ? "month" : daysInclusive(w.from, w.to) > 31 ? "week" : "day";
  const [rowsRaw, prevRaw, teamRaw] = await Promise.all([
    findTargets(caller, w.f),
    findTargets(caller, { ...w.f, from: w.prevFrom, to: w.prevTo }),
    isEmployee(caller) ? Promise.resolve([])
      : isManager(caller) ? findTargets(caller, { ...w.f, assignmentType: "team", employeeId: null, branchId: null, departmentId: null })
        : findTargets(caller, { ...w.f, assignmentType: "team", employeeId: null }),
  ]);
  const [rows, prev, teamRows] = await Promise.all([serialize(rowsRaw, w.today), serialize(prevRaw, w.today), serialize(teamRaw, w.today)]);
  const totals = sumRows(rows);
  const prevTotals = sumRows(prev);

  // Sales per bucket + prorated target per bucket, and the cumulative attainment line (this window vs previous).
  const [orders, prevOrders] = await Promise.all([
    creditedOrders(rowsRaw, w.from, w.to),
    creditedOrders(prevRaw, w.prevFrom, w.prevTo),
  ]);
  const buckets = new Map<string, { sales: number; orders: number; target: number }>();
  for (let d = w.from; d <= w.to; d = shiftDay(d, 1)) {
    const k = bucketOf(d, group);
    if (!buckets.has(k)) buckets.set(k, { sales: 0, orders: 0, target: 0 });
    // Each target's amount spread evenly over its days.
    for (const t of rowsRaw) {
      if (t.targetAmount && d >= t.startDate && d <= t.endDate) buckets.get(k)!.target += t.targetAmount / daysInclusive(t.startDate, t.endDate);
    }
  }
  orders.forEach((o) => {
    const b = buckets.get(bucketOf(o.orderDate, group));
    if (b) { b.sales += o.amount; b.orders += o.deducted ? -1 : 1; }
  });
  // Manager: the team target's own pace per bucket, beside the members' pace.
  const teamPace = new Map<string, number>();
  if (isManager(caller)) {
    for (let d = w.from; d <= w.to; d = shiftDay(d, 1)) {
      for (const t of teamRaw) {
        if (t.targetAmount && d >= t.startDate && d <= t.endDate) {
          const k = bucketOf(d, group);
          teamPace.set(k, (teamPace.get(k) ?? 0) + t.targetAmount / daysInclusive(t.startDate, t.endDate));
        }
      }
    }
  }
  const series = Array.from(buckets, ([bucket, v]) => ({
    bucket, sales: round2(v.sales), orders: v.orders, target: round2(v.target),
    ...(isManager(caller) ? { teamTarget: teamPace.has(bucket) ? round2(teamPace.get(bucket)!) : null } : {}),
  }));
  const peak = series.reduce((m, s) => Math.max(m, s.sales), 0);

  const cumulative = (list: any[], start: string, end: string) => {
    const byDay = new Map<string, number>();
    list.forEach((o) => byDay.set(o.orderDate, (byDay.get(o.orderDate) ?? 0) + o.amount));
    const out: number[] = [];
    let run = 0;
    for (let d = start; d <= end; d = shiftDay(d, 1)) { run += byDay.get(d) ?? 0; out.push(round2(run)); }
    return out;
  };
  const cur = cumulative(orders, w.from, w.to);
  const prv = cumulative(prevOrders, w.prevFrom, w.prevTo);
  const todayIndex = w.today < w.from ? -1 : w.today > w.to ? cur.length - 1 : daysInclusive(w.from, w.today) - 1;
  const attainment = cur.map((v, i) => ({ day: i + 1, date: shiftDay(w.from, i), current: i <= todayIndex ? v : null, previous: prv[i] ?? null }));

  const [teams, activity, manager] = await Promise.all([
    isEmployee(caller) ? Promise.resolve([]) : teamsOf(rows, teamRows),
    recentActivity(caller, rowsRaw.map((t) => t.id).concat(teamRaw.map((t) => t.id)), orders),
    isManager(caller) ? managerExtras(caller, w, rowsRaw, rows, teamRaw, teamRows, totals) : Promise.resolve(null),
  ]);
  return {
    window: { from: w.from, to: w.to, label: w.label, periodType: w.periodType, group, previous: { from: w.prevFrom, to: w.prevTo }, today: w.today, daysLeft: w.today > w.to ? 0 : w.today < w.from ? daysInclusive(w.from, w.to) : daysInclusive(w.today, w.to) },
    totals: { ...totals, employees: new Set(rows.map((r) => r.employee?.id)).size },
    gauge: {
      percent: totals.achievementPercent ?? totals.orderPercent ?? 0,
      previousPercent: prevTotals.achievementPercent ?? prevTotals.orderPercent ?? 0,
      change: round2((totals.achievementPercent ?? totals.orderPercent ?? 0) - (prevTotals.achievementPercent ?? prevTotals.orderPercent ?? 0)),
    },
    previousTotals: prevTotals,
    salesChange: pct(totals.salesAmount - prevTotals.salesAmount, prevTotals.salesAmount),
    leaderboard: leaderboardOf(rows, manager?.facts),
    atRisk: (manager ? byBiggestGap : <T,>(x: T[]) => x)(rows.filter((r) => r.progressStatus === "at_risk" || (r.progressStatus === "overdue")).map((r) => ({ targetId: r.id, employee: r.employee, progressPercent: r.progressPercent, expectedPercent: r.expectedPercent, status: r.progressStatus, statusLabel: r.statusLabel,
      ...(manager ? {
        targetAmount: r.targetAmount, achievedAmount: r.achievedAmount, remainingAmount: r.remainingAmount,
        targetOrderCount: r.targetOrderCount, achievedOrders: r.achievedOrders, remainingOrders: r.remainingOrders,
        daysRemaining: r.daysRemaining, requiredDaily: r.pace?.metric === "amount" ? r.pace.requiredDaily : null,
        requiredOrdersDaily: r.pace?.metric === "orders" ? r.pace.requiredDaily : null,
        ...manager.facts.get(r.id),
      } : {}),
    }))),
    teams,
    teamTargets: teamRows,
    series,
    seriesPeak: round2(peak),
    attainment,
    topOrders: orders.filter((o) => !o.deducted).slice(0, 10),
    recentActivity: activity,
    definition: SALES_DEFINITION,
    ...(manager ? { manager: manager.out } : {}),
  };
};

/**
 * Manager-only additions to the dashboard (nothing existing changes):
 *  drafts      the members' sold figure split: how much is still in draft orders
 *              (drafts DO count toward targets — same rule as the admin page)
 *  teamTargets per team target: its draft share and how far it is from the
 *              members' own targets added up (mismatch over 20%)
 *  people      everyone with an employee target in the period and branch (the
 *              employee filter's choices), with code, branch and %
 *  filtersIgnoredOnTeamTarget  the team target always covers the whole team
 */
const managerExtras = async (
  caller: Caller, w: ReturnType<typeof windowOf>, rowsRaw: TargetRow[], rows: Row[], teamRaw: TargetRow[], teamRows: Row[], totals: ReturnType<typeof sumRows>
) => {
  const filtered = Boolean(w.f.employeeId || w.f.branchId || w.f.departmentId);
  const [facts, teamFacts, peopleRows, allMembersRaw] = await Promise.all([
    orderFactsOf(rowsRaw),
    orderFactsOf(teamRaw),
    w.f.employeeId ? findTargets(caller, { ...w.f, employeeId: null }).then((r) => serialize(r, w.today)) : Promise.resolve(rows),
    filtered ? findTargets(caller, { ...w.f, employeeId: null, branchId: null, departmentId: null }) : Promise.resolve(rowsRaw),
  ]);
  const membersTargetAll = round2(allMembersRaw.reduce((a, t) => a + (t.targetAmount ?? 0), 0));
  // Same rows as "Sold so far": amount targets only for ₹, every target for orders.
  let draftAmount = 0;
  let draftOrders = 0;
  rows.forEach((r) => {
    const f = facts.get(r.id);
    if (!f) return;
    if (r.targetAmount !== null) draftAmount += f.draftAmount ?? 0;
    draftOrders += f.draftOrders ?? 0;
  });
  const out = {
    soldRule: "Sold = sale orders created in the period that are not cancelled, rejected or deleted, before GST. Draft orders count; they are shown separately.",
    drafts: { amount: round2(draftAmount), orders: draftOrders, ofSoldPercent: totals.achievedAmount > 0 ? round2((draftAmount / totals.achievedAmount) * 100) : null },
    teamTargets: teamRows.map((tt) => ({
      id: tt.id,
      draftAmount: teamFacts.get(tt.id)?.draftAmount ?? null,
      draftOrders: teamFacts.get(tt.id)?.draftOrders ?? null,
      lastOrderDate: teamFacts.get(tt.id)?.lastOrderDate ?? null,
      membersTargetAmount: membersTargetAll,
      ...targetMismatch(tt.targetAmount, membersTargetAll),
    })),
    filtersIgnoredOnTeamTarget: filtered && teamRows.length > 0,
    people: peopleRows
      .filter((r) => r.employee?.id)
      .map((r) => ({ id: r.employee!.id, name: r.employee!.name, employeeCode: r.employee!.employeeCode, branch: r.employee!.branch, targetId: r.id, progressPercent: r.progressPercent, status: r.progressStatus }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name))),
  };
  return { facts, out };
};

/**
 * GET /sales-targets/leaderboard — one page of the dashboard's leaderboard.
 * Same filters as /dashboard. Ranks are worked out over everyone first, so a
 * search keeps each person's real rank. ?search (name, employee ID, email),
 * ?page, ?limit (≤ 100, default 10).
 */
export const getLeaderboard = async (caller: Caller, query: any) => {
  // Rank everyone first: the search must not narrow the targets being ranked.
  const { search: _search, ...rest } = query ?? {};
  const w = windowOf(rest);
  const page = Math.max(1, Math.floor(Number(query?.page)) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(query?.limit)) || 10));
  const search = String(query?.search ?? "").trim().toLowerCase().slice(0, 100);
  const raw = await findTargets(caller, w.f);
  const all = leaderboardOf(await serialize(raw, w.today), isManager(caller) ? await orderFactsOf(raw) : undefined);
  const found = search
    ? all.filter((r: any) => [r.employee?.name, r.employee?.employeeCode, r.employee?.email].some((v) => String(v ?? "").toLowerCase().includes(search)))
    : all;
  // ?sort / ?dir reorder the page without changing anyone's rank.
  const order = parseBoardSort(query?.sort, query?.dir);
  const rows = order.sort === "rank" && order.dir === "asc" ? found : sortBoard(found, order.sort, order.dir);
  const totalPages = Math.ceil(rows.length / limit);
  return {
    items: rows.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total: rows.length, totalPages, hasPrev: page > 1, hasNext: page < totalPages },
    totalPeople: all.length,
    sort: order,
  };
};

/** GET /sales-targets/team — one manager's team (manager: their own; admin: ?managerId=). */
export const getTeamPerformance = async (caller: Caller, query: any) => {
  if (isEmployee(caller)) throw new ServiceError("Team performance is for admins and managers", 403);
  const managerId = isManager(caller) ? caller.userId : query?.managerId ? Number(query.managerId) : null;
  if (!managerId || !Number.isInteger(managerId)) throw new ServiceError("Choose a manager (managerId)", 400, { field: "managerId" });
  if (isManager(caller) && query?.managerId && Number(query.managerId) !== caller.userId) {
    // A manager can look at a sub-team inside their own team, never another manager's team.
    const { teamMembers } = await import("./salesTarget.service");
    const mine = await teamMembers(caller.userId, companyOf(caller));
    if (!mine.includes(Number(query.managerId))) throw new ServiceError("You can only see your own team", 403);
  }
  const effective = isManager(caller) && query?.managerId ? Number(query.managerId) : managerId;
  const dash = await getDashboard(caller, { ...query, managerId: effective });
  const [mgr]: any[] = await sequelize.query(`SELECT "id", "firstName", "lastName", "email", "role" FROM "users" WHERE "id" = :id`, { replacements: { id: effective }, type: QueryTypes.SELECT });
  if (!mgr || mgr.role !== "manager") throw new ServiceError("Manager not found", 404);
  return {
    manager: { id: Number(mgr.id), name: fullName(mgr), email: mgr.email },
    ...dash,
    completed: dash.leaderboard.filter((l) => l.status === "achieved"),
  };
};

// ── Reports & export ─────────────────────────────────────────────────────

const REPORT_TYPES = ["employee", "team", "monthly", "quarterly", "yearly", "contribution", "achieved", "at_risk", "missed", "company"] as const;

export const getReport = async (caller: Caller, query: any) => {
  if (isEmployee(caller)) throw new ServiceError("Reports are for admins and managers", 403);
  const type = String(query?.type ?? "employee").toLowerCase();
  if (!REPORT_TYPES.includes(type as any)) throw new ServiceError(`type must be one of ${REPORT_TYPES.join(", ")}`, 400, { field: "type" });
  const q = { ...query };
  if (["monthly", "quarterly", "yearly"].includes(type)) q.periodType = type;
  const f: ListFilters = parseFilters(q);
  const all = await serialize(await findTargets(caller, f));
  const employees = all.filter((r) => r.assignmentType === "employee");
  let rows: any[];
  switch (type) {
    case "team": rows = await teamsOf(employees, all.filter((r) => r.assignmentType === "team")); break;
    case "achieved": rows = all.filter((r) => r.progressStatus === "achieved"); break;
    case "at_risk": rows = all.filter((r) => r.progressStatus === "at_risk"); break;
    case "missed": rows = all.filter((r) => r.progressStatus === "overdue"); break;
    case "company": rows = [{ ...sumRows(employees), periodType: f.periodType ?? "all" }]; break;
    case "contribution": rows = await creditedOrders(await findTargets(caller, f), f.from ?? "1900-01-01", f.to ?? "2999-12-31"); break;
    default: rows = all;
  }
  return { type, filters: { ...f, page: undefined, limit: undefined }, rows, total: rows.length, definition: SALES_DEFINITION };
};

/** GET /sales-targets/export — Excel: Definition, Targets, Contributions (scoped like the list). */
export const exportTargets = async (caller: Caller, query: any) => {
  if (isEmployee(caller)) throw new ServiceError("Employees can't export targets", 403);
  if (!(await userHasPermission(caller.userId, caller.role, "sales-target", "export"))) throw new ServiceError("You don't have 'sales-target:export' permission", 403);
  // Manager: exactly what the dashboard shows for the same filters — the
  // members' targets of the period's type plus the whole team's target — with
  // the draft share and a Summary sheet. Admin / owner: unchanged.
  const mw = isManager(caller) ? windowOf(query) : null;
  const f: ListFilters = mw ? { ...mw.f, assignmentType: null } : parseFilters(query);
  const raw = mw
    ? (await Promise.all([findTargets(caller, mw.f), findTargets(caller, { ...mw.f, assignmentType: "team", employeeId: null, branchId: null, departmentId: null })])).flat()
    : await findTargets(caller, f);
  const rows = (await serialize(raw, mw?.today)).filter((r) => !f.progressStatus || f.progressStatus.includes(r.progressStatus));
  const orders = await creditedOrders(raw.filter((t) => rows.some((r) => r.id === t.id)), f.from ?? "1900-01-01", f.to ?? "2999-12-31");
  const facts = mw ? await orderFactsOf(raw) : null;

  const wb = new ExcelJS.Workbook();
  wb.creator = "SalesVera";
  const def = wb.addWorksheet("Definition");
  def.columns = [{ header: "Item", key: "k", width: 28 }, { header: "Value", key: "v", width: 110 }];
  def.addRows([
    { k: "Sales calculation", v: SALES_DEFINITION },
    { k: "Achievement %", v: "Achieved sales amount ÷ target sales amount × 100 (orders: completed ÷ target orders × 100)" },
    { k: "Remaining", v: "MAX(target − achieved, 0)" },
    { k: "Generated (IST)", v: istToday() },
    { k: "Filters", v: JSON.stringify({ from: f.from, to: f.to, periodType: f.periodType, status: f.progressStatus, employeeId: f.employeeId, teamId: f.teamManagerId, departmentId: f.departmentId, branchId: f.branchId }) },
  ]);
  if (mw && facts) {
    // Summary: the dashboard's two cards, same numbers.
    const members = rows.filter((r) => r.assignmentType === "employee");
    const m = sumRows(members);
    const drafts = members.reduce((a, r) => a + (r.targetAmount !== null ? facts.get(r.id)?.draftAmount ?? 0 : 0), 0);
    const sum = wb.addWorksheet("Summary");
    sum.columns = [{ header: "Item", key: "k", width: 50 }, { header: "Value", key: "v", width: 26 }];
    sum.addRows([
      { k: "Period", v: `${mw.label} (${mw.from} to ${mw.to})` },
      { k: "Members with a target", v: m.targets },
      { k: "Members' targets added up", v: m.targetAmount },
      { k: "Members' sold so far", v: m.achievedAmount },
      { k: "  of which in draft orders (counted)", v: round2(drafts) },
      { k: "Members' achievement %", v: m.achievementPercent ?? "" },
      { k: "Members who reached their target", v: `${m.achievedCount} of ${m.targets}` },
      ...rows.filter((r) => r.assignmentType === "team").flatMap((tt) => [
        { k: `Team target "${tt.name}"`, v: tt.targetAmount ?? "" },
        { k: "  team sold so far (every order of the whole team)", v: tt.achievedAmount },
        { k: "  of which in draft orders (counted)", v: facts.get(tt.id)?.draftAmount ?? "" },
        { k: "  team achievement %", v: tt.amountPercent ?? tt.orderPercent ?? "" },
      ]),
    ]);
    sum.getColumn("v").numFmt = "#,##0.00";
    sum.getRow(1).font = { bold: true };
  }
  const ws = wb.addWorksheet("Targets");
  ws.columns = [
    { header: "Target", key: "name", width: 28 }, { header: "Assigned to", key: "assignee", width: 26 }, { header: "Type", key: "assignmentType", width: 10 },
    { header: "Employee ID", key: "code", width: 12 }, { header: "Department", key: "department", width: 16 }, { header: "Period", key: "periodType", width: 10 },
    { header: "Period Label", key: "periodLabel", width: 26 },
    { header: "Start", key: "startDate", width: 12 }, { header: "End", key: "endDate", width: 12 },
    { header: "Target Amount", key: "targetAmount", width: 15 }, { header: "Achieved Amount", key: "achievedAmount", width: 16 }, { header: "Remaining Amount", key: "remainingAmount", width: 17 },
    { header: "Achievement %", key: "amountPercent", width: 14 }, { header: "Target Orders", key: "targetOrderCount", width: 13 }, { header: "Completed Orders", key: "achievedOrders", width: 16 },
    { header: "Order %", key: "orderPercent", width: 10 }, { header: "Status", key: "statusLabel", width: 13 }, { header: "Days Left", key: "daysRemaining", width: 10 },
    ...(facts ? [
      { header: "Of Achieved: In Draft Orders", key: "draftAmount", width: 18 }, { header: "Draft Orders", key: "draftOrders", width: 12 },
      { header: "Needed Per Day", key: "requiredDaily", width: 15 }, { header: "Last Order", key: "lastOrderDate", width: 12 },
    ] : []),
  ];
  rows.forEach((r) => ws.addRow({
    ...r, assignee: r.assigneeName, code: r.employee?.employeeCode ?? "", department: r.employee?.department ?? "",
    targetAmount: r.targetAmount ?? "", remainingAmount: r.remainingAmount ?? "", amountPercent: r.amountPercent ?? "",
    targetOrderCount: r.targetOrderCount ?? "", orderPercent: r.orderPercent ?? "",
    ...(facts ? {
      draftAmount: facts.get(r.id)?.draftAmount ?? "", draftOrders: facts.get(r.id)?.draftOrders ?? "",
      requiredDaily: r.pace?.metric === "amount" && r.pace.requiredDaily !== null ? r.pace.requiredDaily : "", lastOrderDate: facts.get(r.id)?.lastOrderDate ?? "",
    } : {}),
  }));
  ["targetAmount", "achievedAmount", "remainingAmount", ...(facts ? ["draftAmount", "requiredDaily"] : [])].forEach((k) => (ws.getColumn(k).numFmt = "#,##0.00"));
  ws.getRow(1).font = { bold: true };
  const os = wb.addWorksheet("Contributions");
  os.columns = [
    { header: "Order", key: "number", width: 16 }, { header: "Date", key: "orderDate", width: 12 }, { header: "Customer", key: "customerName", width: 28 },
    { header: "Credited To", key: "owner", width: 24 }, { header: "Amount (excl. GST)", key: "amount", width: 18 }, { header: "Event", key: "event", width: 40 },
  ];
  orders.forEach((o) => os.addRow({ ...o, owner: o.owner.name, event: o.deducted ? "Cancelled after its period ended (taken off)" : "Order created" }));
  os.getColumn("amount").numFmt = "#,##0.00";
  os.getRow(1).font = { bold: true };
  [def, os].forEach((s) => (s.getRow(1).font = { bold: true }));
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, fileName: `sales-targets-${istToday()}.xlsx`, rows: rows.length };
};
