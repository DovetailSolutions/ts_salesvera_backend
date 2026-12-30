import { Op } from "sequelize";
import {
  User,
  Attendance,
  Meeting,
  MeetingCompany,
  Expense,
  Quotations,
  Invoices,
  Task,
  CompanyLeave,
  Branch,
  Shift,
  Department,
  EmployeeExtraDetails,
} from "../../config/dbConnection";
import { Leave } from "../../app/model/leaverequests";
import { ServiceError } from "../shared/serviceError";
import { dropFellowAdmins, getCompanyScopedChildUserIdsFast } from "../shared/userHierarchy";
import { userHasPermission } from "../../config/checkPermission";
import { getISTDateString } from "../shared/dateUtils";
import * as LeaveRepo from "../leave/leave.repository";
import * as AttendanceRepo from "../attendance/attendance.repository";
import {
  normalizeTaskStatus,
  isOpenTask,
  isTaskOverdue,
  OPEN_TASK_STATUS_VALUES,
  MEETING_SCHEDULED_STATUSES,
  meetingFlags,
  weekOffDays,
  holidaysForBranch,
} from "./employee360.rules";

// ============================================================
// Employee 360 — everything about one person on one screen, for admins,
// the owner and managers:
//   GET /admin/employee-360/:userId?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// profile · attendance · meetings · leave (balances + requests) · expenses ·
// sale orders / proforma invoices / invoices · tasks — all for the chosen
// date range (default: this month, IST).
//
// Who can see whom: only people on the caller's own company team (a manager
// only their team). Each section also needs the caller's own "view"
// permission for that module; a section they can't see comes back null and
// is listed in `hidden`.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

const MAX_DAYS = 366;
const LIST_LIMIT = 300;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IST_MS = 5.5 * 60 * 60 * 1000;

const nameOf = (u: any) =>
  [u?.firstName, u?.lastName].map((s: any) => (s ?? "").trim()).filter(Boolean).join(" ") || u?.email || (u?.id ? `User #${u.id}` : null);
const num = (v: any) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
/** "YYYY-MM-DD" (IST day) → the UTC instant that day starts. */
const istStart = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) - IST_MS);
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

const resolveRange = (fromInput: unknown, toInput: unknown) => {
  const today = getISTDateString();
  const from = typeof fromInput === "string" && fromInput ? fromInput : `${today.slice(0, 8)}01`;
  const to = typeof toInput === "string" && toInput ? toInput : today;
  for (const d of [from, to]) {
    if (!DATE_RE.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw new ServiceError(`Invalid date "${d}", expected YYYY-MM-DD`);
  }
  if (from > to) throw new ServiceError("From date must be on or before To date");
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1;
  if (days > MAX_DAYS) throw new ServiceError(`Pick at most ${MAX_DAYS} days`);
  return { from, to, days, startAt: istStart(from), endBefore: istStart(addDays(to, 1)) };
};

const countBy = (rows: any[], key: (r: any) => string) =>
  rows.reduce<Record<string, number>>((acc, r) => {
    const k = key(r) || "unknown";
    acc[k] = (acc[k] || 0) + 1;
    return acc;
  }, {});

export const getEmployee360 = async (caller: Caller, userIdInput: unknown, fromInput: unknown, toInput: unknown) => {
  const userId = Number(userIdInput);
  if (!Number.isInteger(userId) || userId <= 0) throw new ServiceError("Valid userId is required");
  const range = resolveRange(fromInput, toInput);

  // ── Access: own team only (super_admin: anyone). A manager may also open
  // their own page. ──
  const managerSelf = caller.role === "manager" && userId === caller.userId;
  if (caller.role !== "super_admin" && !managerSelf) {
    const team = await dropFellowAdmins(caller.userId, await getCompanyScopedChildUserIdsFast(caller.userId, caller.companyId));
    if (!team.includes(userId)) throw new ServiceError("This person is not on your team", 403);
  }

  const user: any = await User.findByPk(userId, {
    attributes: ["id", "firstName", "lastName", "email", "phone", "role", "status", "employeeCode", "createdAt", "attendanceAccess", "isDeviceSecurityRequired", "profile"],
    include: [
      { model: Branch, as: "branch", attributes: ["id", "branchName"], required: false },
      { model: Shift, as: "shift", attributes: ["id", "shiftName", "startTime", "endTime"], required: false },
      { model: Department, as: "department", attributes: ["id", "deptName"], required: false },
      { model: User, as: "creators", attributes: ["id", "firstName", "lastName", "email", "role"], through: { attributes: [] }, required: false },
      { model: EmployeeExtraDetails, as: "extraDetails", attributes: ["employeeIdExternal", "jobTitle", "employeeType", "officialEmail", "dateOfJoining"], required: false },
    ],
  });
  if (!user || user.status === "delete") throw new ServiceError("Employee not found", 404);

  const can = async (module: string, action = "view") => userHasPermission(caller.userId, caller.role, module, action);
  const [canAttendance, canMeeting, canLeave, canExpense, canQuotation, canInvoice, canProforma, canTask] = await Promise.all([
    can("attendance"),
    can("meeting"),
    can("leave"),
    can("expense"),
    can("quotation"),
    can("invoice"),
    can("proformainvoice"),
    can("task"),
  ]);
  const hidden: string[] = [];
  const guard = async <T>(name: string, allowed: boolean, fn: () => Promise<T>): Promise<T | null> => {
    if (!allowed) {
      hidden.push(name);
      return null;
    }
    return fn();
  };

  const creator = (user.creators || [])[0];
  const extra = user.extraDetails || {};
  const profile = {
    id: user.id,
    name: nameOf(user),
    email: user.email,
    phone: user.phone ?? null,
    role: user.role,
    status: user.status,
    photo: user.profile ?? null,
    employeeId: extra.employeeIdExternal || user.employeeCode || null,
    designation: extra.jobTitle ?? null,
    employeeType: extra.employeeType ?? null,
    joinedOn: extra.dateOfJoining ?? (user.createdAt ? new Date(user.createdAt).toISOString().slice(0, 10) : null),
    branch: user.branch?.branchName ?? null,
    department: user.department?.deptName ?? null,
    shift: user.shift ? { name: user.shift.shiftName, start: user.shift.startTime, end: user.shift.endTime } : null,
    reportsTo: creator ? { id: creator.id, name: nameOf(creator), role: creator.role } : null,
    attendanceFrom: user.attendanceAccess || "both",
    deviceSecurity: !!user.isDeviceSecurityRequired,
  };

  const inRange = { [Op.gte]: range.startAt, [Op.lt]: range.endBefore };

  const [attendance, meetings, leaves, expenses, sales, tasks] = await Promise.all([
    // ── Attendance ──
    guard("attendance", canAttendance, async () => {
      const rows: any[] = await (Attendance as any).findAll({
        where: { employee_id: userId, date: { [Op.between]: [range.from, range.to] } },
        attributes: ["id", "date", "status", "dayType", "punch_in", "punch_out", "working_hours", "late", "earlyDeparture", "overtime", "locationNameIn", "locationNameOut", "totalTravelDistanceKm", "attendanceSource", "statusReason", "autoPunchedOut", "originalPunchIn", "originalPunchOut"],
        order: [["date", "DESC"], ["punch_in", "DESC"]],
      });
      // One status per day (several punch sessions can share a date).
      const days = new Map<string, any[]>();
      rows.forEach((r) => days.set(String(r.date), [...(days.get(String(r.date)) || []), r]));
      const dayStatus = (list: any[]) => {
        const s = list.map((r) => r.status);
        if (s.some((x) => ["present", "in", "out"].includes(x))) return "present";
        if (s.some((x) => ["leave", "leaveApproved"].includes(x))) return "leave";
        if (s.includes("holiday")) return "holiday";
        if (s.includes("absent")) return "absent";
        return s[0] || "unknown";
      };
      const perDay = [...days.entries()].map(([date, list]) => ({ date, status: dayStatus(list), list }));
      // For the calendar: holidays and weekly offs, resolved the same way as
      // the attendance register (company holidays; configured working days,
      // Sunday only when none are set).
      const [company, holidayRows]: [any, any[]] = caller.companyId
        ? await Promise.all([
            AttendanceRepo.findCompanyById(caller.companyId),
            AttendanceRepo.findCompanyHolidaysInRange({ companyId: caller.companyId, startDate: range.from, endDate: range.to }),
          ])
        : [null, []];
      const presentDays = perDay.filter((d) => d.status === "present");
      const hours = rows.reduce((s, r) => s + num(r.working_hours), 0);
      // FIX: the average divided ALL hours by "present" days only, so hours of
      // days the policy marked absent (e.g. short or late days) inflated it
      // (21.5 h/day). Average over the days actually worked (a check-in or hours).
      const workedDays = perDay.filter((d) => d.list.some((r) => r.punch_in || num(r.working_hours) > 0)).length;
      return {
        summary: {
          daysInRange: range.days,
          presentDays: presentDays.length,
          absentDays: perDay.filter((d) => d.status === "absent").length,
          leaveDays: perDay.filter((d) => d.status === "leave").length,
          holidayDays: perDay.filter((d) => d.status === "holiday").length,
          lateDays: perDay.filter((d) => d.list.some((r) => r.late)).length,
          earlyDepartures: perDay.filter((d) => d.list.some((r) => r.earlyDeparture)).length,
          totalWorkingHours: round(hours),
          workedDays,
          avgWorkingHours: workedDays ? round(hours / workedDays) : 0,
          travelKm: round(rows.reduce((s, r) => s + num(r.totalTravelDistanceKm), 0)),
          // Sessions the system closed (missed punch-out): their hours run to
          // the auto punch-out time, not to when the person really left.
          autoCheckOuts: rows.filter((r) => r.autoPunchedOut).length,
        },
        calendar: {
          weekOffDays: weekOffDays(company?.companyWorkingDays),
          // FIX: holidays are one row per branch, so each came back once per
          // branch. Only the employee's own branch (and company-wide ones).
          holidays: holidaysForBranch(holidayRows, user.branch?.id ?? null),
        },
        records: rows.slice(0, LIST_LIMIT).map((r) => ({
          id: r.id,
          date: r.date,
          status: r.status,
          dayType: r.dayType ?? null,
          punchIn: r.punch_in,
          punchOut: r.punch_out,
          workingHours: r.working_hours != null ? round(num(r.working_hours)) : null,
          late: !!r.late,
          earlyDeparture: !!r.earlyDeparture,
          locationIn: r.locationNameIn ?? null,
          locationOut: r.locationNameOut ?? null,
          travelKm: r.totalTravelDistanceKm != null ? round(num(r.totalTravelDistanceKm)) : null,
          source: r.attendanceSource ?? null,
          // Why the attendance policy gave this status (e.g. "2.71 h worked … (shift rules)").
          reason: r.statusReason ?? null,
          autoCheckOut: !!r.autoPunchedOut,
          // A regularization replaced the punch times; these are what was there before.
          corrected: r.attendanceSource === "REGULARIZATION",
          originalPunchIn: r.attendanceSource === "REGULARIZATION" ? r.originalPunchIn ?? null : null,
          originalPunchOut: r.attendanceSource === "REGULARIZATION" ? r.originalPunchOut ?? null : null,
        })),
      };
    }),

    // ── Meetings ──
    guard("meetings", canMeeting, async () => {
      const where = {
        userId,
        [Op.or]: [{ scheduledTime: inRange }, { meetingTimeIn: inRange }, { scheduledTime: null, createdAt: inRange }],
      };
      const rows: any[] = await (Meeting as any).findAll({
        where,
        attributes: ["id", "status", "meetingPurpose", "scheduledTime", "meetingTimeIn", "meetingTimeOut", "totalDistance", "createdAt"],
        include: [{ model: MeetingCompany, attributes: ["id", "companyName", "personName", "mobileNumber"], required: false }],
        order: [["createdAt", "DESC"]],
        limit: 2000,
      });
      const byStatus = countBy(rows, (r) => r.status);
      const nowMs = Date.now();
      const flagsOf = (r: any) => meetingFlags({ status: r.status, scheduledTime: r.scheduledTime, timeIn: r.meetingTimeIn, timeOut: r.meetingTimeOut }, nowMs);
      const flagged = rows.map(flagsOf);
      return {
        summary: {
          total: rows.length,
          // An ended meeting is "out" (the app counts out + completed as done).
          completed: (byStatus.out || 0) + (byStatus.completed || 0),
          inProgress: byStatus.in || 0,
          // FIX: only "pending" was counted, but the app saves a booked meeting
          // as "scheduled", so the summary said 0 while the table listed one.
          scheduled: MEETING_SCHEDULED_STATUSES.reduce((s, k) => s + (byStatus[k] || 0), 0),
          overdue: flagged.filter((f) => f.overdue).length,
          longRunning: flagged.filter((f) => f.longRunning).length,
          cancelled: byStatus.cancelled || 0,
          clientsMet: new Set(rows.filter((r) => r.status === "out" || r.status === "completed").map((r) => r.MeetingCompany?.id).filter(Boolean)).size,
          distanceKm: round(rows.reduce((s, r) => s + num(r.totalDistance), 0)),
        },
        records: rows.slice(0, LIST_LIMIT).map((r, i) => ({
          id: r.id,
          client: r.MeetingCompany?.companyName ?? null,
          contactPerson: r.MeetingCompany?.personName ?? null,
          contactPhone: r.MeetingCompany?.mobileNumber ?? null,
          purpose: r.meetingPurpose ?? null,
          status: r.status,
          scheduledTime: r.scheduledTime,
          timeIn: r.meetingTimeIn,
          timeOut: r.meetingTimeOut,
          distanceKm: r.totalDistance != null ? round(num(r.totalDistance)) : null,
          ...flagged[i],
        })),
      };
    }),

    // ── Leave ──
    guard("leaves", canLeave, async () => {
      const rows: any[] = await (Leave as any).findAll({
        where: { employee_id: userId, from_date: { [Op.lte]: range.to }, to_date: { [Op.gte]: range.from } },
        order: [["from_date", "DESC"]],
        limit: LIST_LIMIT,
      });
      const typeIds = [...new Set(rows.map((r) => r.companyLeaveId).filter(Boolean))];
      const types: any[] = typeIds.length ? await (CompanyLeave as any).findAll({ where: { id: { [Op.in]: typeIds } }, attributes: ["id", "leaveName"] }) : [];
      const typeName = new Map(types.map((t) => [t.id, t.leaveName]));
      const year = Number(range.to.slice(0, 4));
      const balances: any[] = await LeaveRepo.findEmployeeLeaveTypeBalances(userId, year);
      const days = (r: any) => (r.chargedDays != null ? num(r.chargedDays) : (Date.parse(r.to_date) - Date.parse(r.from_date)) / 86400000 + 1);
      return {
        summary: {
          requests: rows.length,
          approvedDays: round(rows.filter((r) => r.status === "approved").reduce((s, r) => s + days(r), 0)),
          pending: rows.filter((r) => r.status === "pending").length,
          rejected: rows.filter((r) => r.status === "rejected").length,
        },
        balances: {
          year,
          items: balances.map((b) => ({
            leaveType: b.leaveType?.leaveName ?? `#${b.companyLeaveId}`,
            allocated: num(b.allocated),
            carriedForward: num(b.carriedForward),
            used: num(b.used),
            remaining: round(num(b.allocated) + num(b.carriedForward) - num(b.used)),
          })),
        },
        records: rows.map((r) => ({
          id: r.id,
          from: r.from_date,
          to: r.to_date,
          leaveType: typeName.get(r.companyLeaveId) ?? r.leaveSession ?? null,
          session: r.leaveSession ?? null,
          days: round(days(r)),
          status: r.status,
          reason: r.reason ?? null,
        })),
      };
    }),

    // ── Expenses ──
    guard("expenses", canExpense, async () => {
      const rows: any[] = await (Expense as any).findAll({
        where: { userId, [Op.or]: [{ date: { [Op.between]: [range.from, range.to] } }, { date: null, createdAt: inRange }] },
        attributes: ["id", "title", "category", "total_amount", "amount", "date", "approvedByAdmin", "totalDistance", "location", "createdAt"],
        order: [["createdAt", "DESC"]],
        limit: 2000,
      });
      const amt = (r: any) => num(r.total_amount ?? r.amount);
      const sum = (status: string) => round(rows.filter((r) => r.approvedByAdmin === status).reduce((s, r) => s + amt(r), 0));
      return {
        summary: {
          count: rows.length,
          totalAmount: round(rows.reduce((s, r) => s + amt(r), 0)),
          approvedAmount: sum("accepted"),
          pendingAmount: sum("pending"),
          rejectedAmount: sum("rejected"),
        },
        records: rows.slice(0, LIST_LIMIT).map((r) => ({
          id: r.id,
          title: r.title ?? null,
          category: r.category ?? null,
          amount: round(amt(r)),
          date: r.date ?? (r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : null),
          status: r.approvedByAdmin,
          location: r.location ?? null,
        })),
      };
    }),

    // ── Sales: sale orders, proforma invoices, invoices ──
    (async () => {
      const closed = { [Op.notIn]: ["deleted"] };
      const company = caller.companyId ? { companyId: { [Op.or]: [caller.companyId, 0, null] } } : {};
      const docTotal = (doc: any) => num(doc?.totalValue);
      const summarize = (rows: any[], number: (r: any) => string | null, doc: (r: any) => any) => {
        const live = rows.filter((r) => !["cancelled", "rejected"].includes(String(r.status)));
        return {
          count: rows.length,
          totalValue: round(live.reduce((s, r) => s + docTotal(doc(r)), 0)),
          byStatus: countBy(rows, (r) => String(r.status)),
          records: rows.slice(0, LIST_LIMIT).map((r) => ({
            id: r.id,
            number: number(r),
            customer: r.customerName || doc(r)?.billToName || null,
            status: r.status,
            total: round(docTotal(doc(r))),
            date: doc(r)?.date || (r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : null),
            finalized: r.isFinalized ?? undefined,
          })),
        };
      };
      const [saleOrders, proformas, invoices] = await Promise.all([
        guard("saleOrders", canQuotation, async () => {
          const rows: any[] = await (Quotations as any).findAll({
            where: { userId, status: closed, createdAt: inRange, ...company },
            attributes: ["id", "quotationNumber", "customerName", "status", "quotation", "createdAt"],
            order: [["createdAt", "DESC"]],
            limit: 2000,
          });
          return summarize(rows, (r) => r.quotationNumber || `#${r.id}`, (r) => r.quotation?.quotation || r.quotation || {});
        }),
        guard("proformaInvoices", canProforma || canInvoice, async () => {
          const rows: any[] = await (Invoices as any).findAll({
            where: { userId, status: closed, isFinalized: false, createdAt: inRange, ...(caller.companyId ? { companyId: { [Op.or]: [caller.companyId, null] } } : {}) },
            attributes: ["id", "invoiceNumber", "customerName", "status", "invoice", "isFinalized", "createdAt"],
            order: [["createdAt", "DESC"]],
            limit: 2000,
          });
          return summarize(rows, (r) => r.invoiceNumber || `#${r.id}`, (r) => r.invoice || {});
        }),
        guard("invoices", canInvoice, async () => {
          const rows: any[] = await (Invoices as any).findAll({
            where: { userId, status: closed, isFinalized: true, createdAt: inRange, ...(caller.companyId ? { companyId: { [Op.or]: [caller.companyId, null] } } : {}) },
            attributes: ["id", "invoiceNumber", "customerName", "status", "invoice", "isFinalized", "createdAt"],
            order: [["createdAt", "DESC"]],
            limit: 2000,
          });
          return summarize(rows, (r) => r.invoiceNumber || `#${r.id}`, (r) => r.invoice || {});
        }),
      ]);
      return { saleOrders, proformaInvoices: proformas, invoices };
    })(),

    // ── Tasks ──
    guard("tasks", canTask, async () => {
      const rows: any[] = await (Task as any).findAll({
        where: {
          assignedTo: userId,
          [Op.or]: [{ createdAt: inRange }, { dueDate: { [Op.between]: [range.from, range.to] } }, { status: { [Op.in]: OPEN_TASK_STATUS_VALUES } }],
        },
        attributes: ["id", "title", "status", "priority", "dueDate", "completedAt", "createdAt"],
        order: [["createdAt", "DESC"]],
        limit: 2000,
      });
      const today = getISTDateString();
      // FIX: older rows hold "inreview" / "done"; they showed as "Inreview" and
      // were left out of the open / completed counts. Normalise first.
      const open = rows.filter((r) => isOpenTask(r.status));
      return {
        summary: {
          total: rows.length,
          open: open.length,
          completed: rows.filter((r) => normalizeTaskStatus(r.status) === "completed").length,
          overdue: rows.filter((r) => isTaskOverdue(r.status, r.dueDate, today)).length,
        },
        records: rows.slice(0, LIST_LIMIT).map((r) => ({
          id: r.id,
          title: r.title,
          status: normalizeTaskStatus(r.status),
          priority: r.priority,
          dueDate: r.dueDate,
          completedAt: r.completedAt,
          overdue: isTaskOverdue(r.status, r.dueDate, today),
        })),
      };
    }),
  ]);

  return { range: { from: range.from, to: range.to, days: range.days }, profile, attendance, meetings, leaves, expenses, sales, tasks, hidden };
};
