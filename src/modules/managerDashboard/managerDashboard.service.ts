import { Op } from "sequelize";
import { User, Attendance, Leave, Expense, Shift, CompanyLeave } from "../../config/dbConnection";
import { userHasPermission } from "../../config/checkPermission";
import { getCompanyScopedChildUserIdsFast, dropFellowAdmins, dropDeletedUserIds } from "../shared/userHierarchy";
import { getISTDateString } from "../shared/dateUtils";
import * as AttendanceService from "../attendance/attendance.service";
import * as RegularizationService from "../attendanceRegularization/attendanceRegularization.service";
import * as AttendanceSecurityService from "../attendanceSecurity/attendanceSecurity.service";
import { classifyToday, oldestFirst } from "./managerDashboard.rules";

// ============================================================
// Manager Dashboard — "today" block for the manager's home screen.
// Manager only (route-gated). Read-only: approvals still go through the
// existing approve/reject APIs and their rules.
//
// Every count reuses the source module's own rule so it matches that page:
//   present / on leave today  AttendanceService.attendanceSummary (Attendance page)
//   leave to review           team leave requests with status "pending" (Leave page)
//   expenses to approve       team claims waiting for the manager's stage
//                             (approvedByAdmin = "pending") — dashboard-summary rule
//   attendance corrections    RegularizationService.getRequests status "pending"
//   new phone requests        AttendanceSecurityService.getDeviceRequests status "pending"
// A block the manager has no permission for comes back as null.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

const NON_STAFF_ROLES = ["admin", "user", "super_admin"]; // same as attendance.service onlyStaffIds
const QUEUE_SIZE = 5;
const QUEUE_SCAN = 50;

const nameOf = (u: any) => (u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.email || `User #${u.id}` : "");

// Mirrors checkPermission.ts: attendance-security / attendance-regularization
// also pass for anyone with attendance:view or attendance:update.
const can = async (c: Caller, module: string, action: string) => {
  if (await userHasPermission(c.userId, c.role, module, action)) return true;
  if (module === "attendance-security" || module === "attendance-regularization") {
    return (
      (await userHasPermission(c.userId, c.role, "attendance", action)) ||
      (await userHasPermission(c.userId, c.role, "attendance", "view")) ||
      (await userHasPermission(c.userId, c.role, "attendance", "update"))
    );
  }
  return false;
};

const settle = async <T>(p: Promise<T>): Promise<T | null> => {
  try {
    return await p;
  } catch (e) {
    console.error("managerDashboard block failed:", e);
    return null;
  }
};

const toTime = (d: any) => (d ? new Date(d).toISOString() : null);

export const getToday = async (c: Caller) => {
  const today = getISTDateString();
  const teamAll = await dropFellowAdmins(c.userId, await getCompanyScopedChildUserIdsFast(c.userId, c.companyId));
  const notDeleted = await dropDeletedUserIds(teamAll);

  const [canAttendance, canLeave, canLeaveApprove, canExpense, canExpenseApprove, canCorr, canCorrReview, canDevice, canDeviceReview] =
    await Promise.all([
      can(c, "attendance", "view"),
      can(c, "leave", "view"),
      can(c, "leave", "approve"),
      can(c, "expense", "view"),
      can(c, "expense", "approve"),
      can(c, "attendance-regularization", "view"),
      can(c, "attendance-regularization", "review"),
      can(c, "attendance-security", "view"),
      can(c, "attendance-security", "device-review"),
    ]);

  // ── Today's team ──────────────────────────────────────────
  const todayTeamP = canAttendance
    ? settle((async () => {
        const staff: any[] = notDeleted.length
          ? await (User as any).findAll({
              where: { id: { [Op.in]: notDeleted }, role: { [Op.notIn]: NON_STAFF_ROLES }, status: { [Op.ne]: "delete" } },
              attributes: ["id", "firstName", "lastName", "employeeCode", "role", "status", "shiftId"],
            })
          : [];
        const ids = staff.map((u) => Number(u.id));
        const [summary, rows, leaves, shifts] = await Promise.all([
          AttendanceService.attendanceSummary(c.userId, c.companyId),
          ids.length
            ? (Attendance as any).findAll({
                where: { employee_id: { [Op.in]: ids }, date: today },
                attributes: ["employee_id", "status", "punch_in", "punch_out", "late"],
                order: [["punch_in", "ASC"]],
              })
            : [],
          ids.length
            ? (Leave as any).findAll({
                where: { employee_id: { [Op.in]: ids }, status: "approved", from_date: { [Op.lte]: today }, to_date: { [Op.gte]: today } },
                attributes: ["employee_id"],
              })
            : [],
          (Shift as any).findAll({
            where: { id: { [Op.in]: Array.from(new Set(staff.map((u) => u.shiftId).filter(Boolean))) } },
            attributes: ["id", "startTime"],
          }),
        ]);
        const onLeave = new Set((leaves as any[]).map((l) => Number(l.employee_id)));
        const byUser = new Map<number, any[]>();
        for (const r of rows as any[]) {
          const k = Number(r.employee_id);
          if (!byUser.has(k)) byUser.set(k, []);
          byUser.get(k)!.push(r);
        }
        const people = staff.map((u) => {
          const recs = byUser.get(Number(u.id)) || [];
          const { status, late, presentIndex } = classifyToday(recs, onLeave.has(Number(u.id)));
          const present = presentIndex >= 0 ? recs[presentIndex] : null;
          return {
            id: Number(u.id),
            name: nameOf(u),
            employeeCode: u.employeeCode ?? null,
            active: u.status === "active",
            status,
            late,
            punchIn: toTime(present?.punch_in),
            punchOut: toTime(present?.punch_out),
          };
        });
        const order = { present: 0, on_leave: 1, absent: 2, not_marked: 3 } as const;
        people.sort((a, b) => order[a.status] - order[b.status] || String(a.punchIn).localeCompare(String(b.punchIn)) || a.name.localeCompare(b.name));
        const starts = (shifts as any[]).map((s) => String(s.startTime || "").slice(0, 5)).filter(Boolean).sort();
        return {
          date: today,
          total: summary.totalChildCount,
          present: summary.presentTodayCount,
          onLeave: summary.onLeaveTodayCount,
          late: people.filter((p) => p.status === "present" && p.late).length,
          absent: people.filter((p) => p.status === "absent").length,
          notMarked: people.filter((p) => p.status === "not_marked").length,
          firstShiftStart: starts[0] ?? null,
          people,
        };
      })())
    : null;

  // ── Approvals ─────────────────────────────────────────────
  const leaveP = canLeave
    ? settle((async () => {
        const where = { employee_id: { [Op.in]: notDeleted }, status: "pending" };
        const [count, rows] = await Promise.all([
          notDeleted.length ? (Leave as any).count({ where }) : 0,
          notDeleted.length
            ? (Leave as any).findAll({
                where,
                order: [["createdAt", "ASC"]],
                limit: QUEUE_SIZE,
                attributes: ["id", "employee_id", "from_date", "to_date", "leave_type", "companyLeaveId", "leaveSession", "reason", "createdAt"],
              })
            : [],
        ]);
        return { count, rows };
      })())
    : null;

  const expenseP = canExpense
    ? settle((async () => {
        const where = { userId: { [Op.in]: notDeleted }, approvedByAdmin: "pending" };
        const [count, rows] = await Promise.all([
          notDeleted.length ? (Expense as any).count({ where }) : 0,
          notDeleted.length
            ? (Expense as any).findAll({
                where,
                order: [["createdAt", "ASC"]],
                limit: QUEUE_SIZE,
                attributes: ["id", "userId", "title", "category", "total_amount", "amount", "date", "approvedByAdmin", "approvedBySuperAdmin", "createdAt"],
              })
            : [],
        ]);
        return { count, rows };
      })())
    : null;

  const corrP = canCorr
    ? settle(RegularizationService.getRequests(c.userId, c.role, c.companyId, { status: "pending", page: 1, limit: QUEUE_SCAN }) as Promise<any>)
    : null;
  const deviceP = canDevice
    ? settle(AttendanceSecurityService.getDeviceRequests(c.userId, c.role, c.companyId, { status: "pending", page: 1, limit: QUEUE_SCAN }) as Promise<any>)
    : null;

  // All blocks run in parallel; a failing block comes back null.
  const [todayTeam, leaveBlock, expenseBlock, corrBlock, deviceBlock] = await Promise.all([todayTeamP, leaveP, expenseP, corrP, deviceP]);

  // Names for leave / expense rows, leave type names.
  const userIds = new Set<number>();
  (leaveBlock?.rows || []).forEach((r: any) => userIds.add(Number(r.employee_id)));
  (expenseBlock?.rows || []).forEach((r: any) => userIds.add(Number(r.userId)));
  const [users, leaveTypes]: [any[], any[]] = await Promise.all([
    userIds.size ? (User as any).findAll({ where: { id: { [Op.in]: Array.from(userIds) } }, attributes: ["id", "firstName", "lastName", "employeeCode", "email"] }) : [],
    (leaveBlock?.rows || []).some((r: any) => r.companyLeaveId)
      ? (CompanyLeave as any).findAll({ where: { id: { [Op.in]: (leaveBlock!.rows as any[]).map((r) => r.companyLeaveId).filter(Boolean) } }, attributes: ["id", "leaveName"] })
      : [],
  ]);
  const userById = new Map(users.map((u) => [Number(u.id), u]));
  const leaveTypeName = new Map(leaveTypes.map((t) => [Number(t.id), t.leaveName]));

  const queue: any[] = [];
  for (const r of (leaveBlock?.rows || []) as any[]) {
    const u = userById.get(Number(r.employee_id));
    queue.push({
      kind: "leave", id: r.id, createdAt: r.createdAt, canAct: canLeaveApprove,
      userId: Number(r.employee_id), name: nameOf(u), employeeCode: u?.employeeCode ?? null,
      title: r.companyLeaveId ? leaveTypeName.get(Number(r.companyLeaveId)) || r.leave_type : r.leave_type,
      from: r.from_date, to: r.to_date, session: r.leaveSession ?? null, reason: r.reason ?? null,
    });
  }
  for (const r of (expenseBlock?.rows || []) as any[]) {
    const u = userById.get(Number(r.userId));
    queue.push({
      kind: "expense", id: r.id, createdAt: r.createdAt, canAct: canExpenseApprove,
      userId: Number(r.userId), name: nameOf(u), employeeCode: u?.employeeCode ?? null,
      title: r.title || r.category || "Expense claim", category: r.category ?? null,
      amount: Number(r.total_amount ?? r.amount ?? 0), date: r.date ?? null,
      approvedByAdmin: r.approvedByAdmin, approvedBySuperAdmin: r.approvedBySuperAdmin,
    });
  }
  for (const r of ((corrBlock?.rows || []) as any[])) {
    queue.push({
      kind: "correction", id: r.id, createdAt: r.createdAt, canAct: canCorrReview,
      userId: Number(r.userId ?? r.user?.id), name: nameOf(r.user), employeeCode: r.user?.employeeCode ?? null,
      title: r.requestTypeLabel || r.requestType || "Attendance correction", date: r.attendanceDate ?? null, reason: r.reason ?? null,
    });
  }
  for (const r of ((deviceBlock?.rows || []) as any[])) {
    queue.push({
      kind: "device", id: r.id, createdAt: r.createdAt, canAct: canDeviceReview,
      userId: Number(r.userId), name: nameOf(r.user), employeeCode: r.user?.employeeCode ?? null,
      title: [r.deviceBrand, r.deviceModel].filter(Boolean).join(" ") || r.deviceName || "New phone", reason: r.reason ?? null,
    });
  }

  return {
    date: today,
    team: todayTeam,
    needs: {
      leave: leaveBlock ? leaveBlock.count : null,
      expense: expenseBlock ? expenseBlock.count : null,
      corrections: corrBlock ? Number(corrBlock.total || 0) : null,
      devices: deviceBlock ? Number(deviceBlock.total || 0) : null,
    },
    queue: oldestFirst(queue, QUEUE_SIZE),
  };
};
