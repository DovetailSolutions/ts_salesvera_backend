import ExcelJS from "exceljs";
import { ServiceError } from "../shared/serviceError";
import { Company, Shift } from "../../config/dbConnection";
import { Op } from "sequelize";
import { getCompanySubscription, resolveTenantUserId } from "../subscription/featureAccess.service";
import * as ReportsService from "./reports.service";

// ============================================================
// Module-wise Excel reports, built on the server (Reports page).
//
//   GET /admin/reports/overview  → how many rows each module has for the
//                                  chosen company + period (+ plan gating)
//   GET /admin/reports/download  → .xlsx with the chosen modules
//                                  (?modules=attendance,leaves  or  all)
//
// Same data and scoping as GET /admin/reports/generate (reports.service.ts):
// one company, the caller's team for a manager, the whole company for an
// admin / owner, and modules outside the tenant's plan left out.
//
// Data format: dates are real Excel dates in India time, statuses are plain
// words ("Approved", "In Progress"), money is a ₹ number, durations and
// hours are numbers — so every column sorts and filters correctly.
// ============================================================

export const MODULES = [
  { key: "summary", title: "Summary", sheet: "Summary" },
  { key: "attendance", title: "Attendance Summary", sheet: "Attendance Summary" },
  { key: "attendanceDaily", title: "Daily Attendance", sheet: "Daily Attendance" },
  { key: "lateArrivals", title: "Late Arrivals", sheet: "Late Arrivals" },
  { key: "earlyLeaving", title: "Early Leaving", sheet: "Early Leaving" },
  { key: "overtime", title: "Overtime", sheet: "Overtime" },
  { key: "attendanceDetailed", title: "Detailed Attendance", sheet: "Punch Log" },
  { key: "leaves", title: "Leave Requests", sheet: "Leaves" },
  { key: "meetings", title: "Client Meetings", sheet: "Meetings" },
  { key: "tasks", title: "Tasks", sheet: "Tasks" },
  { key: "expenses", title: "Expenses", sheet: "Expenses" },
  { key: "salesOrders", title: "Sales Orders", sheet: "Sales Orders" },
  { key: "invoices", title: "Proforma & Invoices", sheet: "Invoices" },
] as const;
export type ModuleKey = (typeof MODULES)[number]["key"];
const MODULE_KEYS = MODULES.map((m) => m.key) as string[];

// Plan feature each module needs (none = always available).
const PLAN_FEATURE: Partial<Record<ModuleKey, string>> = {
  meetings: "client_visits",
  expenses: "expenses",
  salesOrders: "order_management",
  invoices: "order_management",
};

interface Caller { userId: number; role: string }

// ── Load (shared by overview + download) ─────────────────────────────────
const load = async (caller: Caller, query: any) => {
  const companyId = Number(query?.companyId);
  const fromDate = String(query?.fromDate || "");
  const toDate = String(query?.toDate || "");
  const report: any = await ReportsService.generateReport(caller.userId, caller.role, companyId, fromDate, toDate);

  const ent = await getCompanySubscription(await resolveTenantUserId(caller.userId, caller.role));
  const lockedByPlan = new Set<ModuleKey>();
  for (const [mod, feature] of Object.entries(PLAN_FEATURE)) {
    if (!(ent.features as any)[feature as string]) lockedByPlan.add(mod as ModuleKey);
  }
  if (lockedByPlan.has("meetings")) report.meetings = [];
  if (lockedByPlan.has("expenses")) report.expenses = [];
  if (lockedByPlan.has("salesOrders")) report.quotations = [];
  if (lockedByPlan.has("invoices")) report.invoices = [];

  // Each person's shift — for "late by" / "left early by" minutes.
  const shiftIds = Array.from(new Set(report.employees.map((e: any) => Number(e.shiftId)).filter(Boolean)));
  const shifts: any[] = shiftIds.length
    ? await (Shift as any).findAll({ where: { id: { [Op.in]: shiftIds } }, attributes: ["id", "shiftName", "startTime", "endTime"] })
    : [];
  report.shiftById = new Map(shifts.map((s: any) => [Number(s.id), s]));
  report.days = buildDays(report);

  const company: any = await Company.findByPk(companyId, { attributes: ["id", "companyName"] });
  return { report, lockedByPlan, companyName: company?.companyName || `Company ${companyId}`, fromDate, toDate };
};

const rowCount = (report: any, key: ModuleKey): number => {
  switch (key) {
    case "summary": return report.employees.length;
    case "attendance": return report.employees.length; // one summary row per person
    case "attendanceDaily": return report.days.length;
    case "lateArrivals": return report.days.filter((d: any) => d.late).length;
    case "earlyLeaving": return report.days.filter((d: any) => d.early).length;
    case "overtime": return report.days.filter((d: any) => d.overtime > 0).length;
    case "attendanceDetailed": return report.attendance.length;
    case "leaves": return report.leaves.length;
    case "meetings": return report.meetings.length;
    case "tasks": return report.tasks.length;
    case "expenses": return report.expenses.length;
    case "salesOrders": return report.quotations.length;
    case "invoices": return report.invoices.length;
  }
};

export const overview = async (caller: Caller, query: any) => {
  const { report, lockedByPlan, companyName, fromDate, toDate } = await load(caller, query);
  return {
    companyId: Number(query.companyId),
    companyName,
    fromDate,
    toDate,
    employees: report.employees.length,
    attendanceDays: report.attendance.length,
    modules: MODULES.map((m) => ({
      key: m.key,
      title: m.title,
      rows: lockedByPlan.has(m.key) ? 0 : rowCount(report, m.key),
      lockedByPlan: lockedByPlan.has(m.key),
    })),
  };
};

// ── Formatting helpers ─────────────────────────────────────────────────────
const IST_MS = 330 * 60000;
/** A Date whose UTC fields read as the India wall-clock time (what Excel shows). */
const istDateTime = (v: any): Date | null => {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : new Date(d.getTime() + IST_MS);
};
/** "YYYY-MM-DD" (or a timestamp) → a date-only Excel value. */
const dateOnly = (v: any): Date | null => {
  if (!v) return null;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s.slice(0, 10)) && s.length <= 10) return new Date(`${s.slice(0, 10)}T00:00:00Z`);
  const ist = istDateTime(v);
  return ist ? new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())) : null;
};
const words = (v: any): string =>
  v === null || v === undefined || v === ""
    ? ""
    : String(v).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).trim();
const money = (v: any): number | null => {
  const n = Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return v === null || v === undefined || v === "" || isNaN(n) ? null : n;
};
const round2 = (n: number) => Math.round(n * 100) / 100;

const ATTENDANCE_STATUS: Record<string, string> = {
  present: "Present", out: "Present", in: "Present", absent: "Absent",
  leave: "On Leave", leaveApproved: "On Leave", leaveReject: "Leave Rejected", holiday: "Holiday",
};
const APPROVAL: Record<string, string> = { pending: "Pending", accepted: "Approved", rejected: "Rejected", not_clear: "Needs Clarification" };
const MEETING_STATUS: Record<string, string> = { pending: "Scheduled", in: "In Progress", out: "Completed", completed: "Completed", cancelled: "Cancelled" };
const TASK_STATUS: Record<string, string> = { todo: "To Do", in_progress: "In Progress", in_review: "In Review", completed: "Completed", cancelled: "Cancelled" };
const MEETING_PURPOSE: Record<string, string> = { newlead: "New Lead" };

const nameOf = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "";
const empId = (u: any) => u?.employeeCode || (u?.id ? `#${u.id}` : "");

// ── Sheet styling ──────────────────────────────────────────────────────────
const BRAND = "FF024AD8";
const THIN = { style: "thin" as const, color: { argb: "FFE2E8F0" } };
const BORDER = { top: THIN, bottom: THIN, left: THIN, right: THIN };

type Col = { header: string; width: number; fmt?: "date" | "datetime" | "time" | "money" | "num" | "int" };
const FMT: Record<string, string> = {
  date: "dd-mmm-yyyy",
  datetime: "dd-mmm-yyyy hh:mm AM/PM",
  time: "hh:mm AM/PM",
  money: '"₹"#,##0.00',
  num: "0.00",
  int: "0",
};

const addTable = (wb: ExcelJS.Workbook, sheetName: string, cols: Col[], rows: any[][], emptyText: string) => {
  const ws = wb.addWorksheet(sheetName, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = cols.map((c) => ({ width: c.width }));
  const head = ws.addRow(cols.map((c) => c.header));
  head.height = 22;
  head.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BRAND } };
    cell.alignment = { vertical: "middle" };
    cell.border = BORDER;
  });
  if (rows.length === 0) {
    const r = ws.addRow([emptyText]);
    ws.mergeCells(r.number, 1, r.number, cols.length);
    r.getCell(1).font = { italic: true, color: { argb: "FF94A3B8" } };
    r.getCell(1).alignment = { horizontal: "center" };
    return ws;
  }
  rows.forEach((values, i) => {
    const r = ws.addRow(values);
    cols.forEach((c, ci) => {
      const cell = r.getCell(ci + 1);
      cell.border = BORDER;
      if (c.fmt) cell.numFmt = FMT[c.fmt];
      if (i % 2 === 1) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
    });
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  return ws;
};

// ── Module sheets ──────────────────────────────────────────────────────────
// ── Attendance: one "day" per person per date ──────────────────────────────
// A day can have several punch sessions; its status / day type come from
// the latest session, hours and overtime add up, first punch-in and last
// punch-out bound the day. Late / early come from the session flags set at
// punch time; the minutes are measured against the person's shift.
const hmToMin = (t: any): number | null => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const istMinutes = (v: any): number | null => {
  const d = istDateTime(v);
  return d ? d.getUTCHours() * 60 + d.getUTCMinutes() : null;
};
const shiftTime = (t: any) => {
  const m = hmToMin(t);
  return m == null ? "" : new Date(Date.UTC(1970, 0, 1, Math.floor(m / 60), m % 60));
};

const buildDays = (r: any) => {
  const people = new Map<number, any>(r.employees.map((e: any) => [Number(e.id), e]));
  const groups = new Map<string, any[]>();
  for (const a of r.attendance) {
    const k = `${a.employee_id}|${String(a.date).slice(0, 10)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(a);
  }
  const days: any[] = [];
  for (const [k, sessions] of groups) {
    sessions.sort((x, y) => Number(x.id) - Number(y.id));
    const last = sessions[sessions.length - 1];
    const empIdNum = Number(k.split("|")[0]);
    const emp = people.get(empIdNum);
    const shift = emp?.shiftId ? r.shiftById?.get(Number(emp.shiftId)) : null;
    const firstIn = sessions.map((x) => x.punch_in).filter(Boolean).sort()[0] || null;
    const lastOut = sessions.map((x) => x.punch_out).filter(Boolean).sort().pop() || null;
    const sStart = hmToMin(shift?.startTime), sEnd = hmToMin(shift?.endTime);
    const overnight = sStart != null && sEnd != null && sEnd < sStart;
    const inMin = istMinutes(firstIn), outMin = istMinutes(lastOut);
    const lateBy = !overnight && sStart != null && inMin != null && inMin > sStart ? inMin - sStart : null;
    const earlyBy = !overnight && sEnd != null && outMin != null && outMin < sEnd ? sEnd - outMin : null;
    days.push({
      emp, empIdNum, date: String(last.date).slice(0, 10), sessions, last, shift,
      status: ATTENDANCE_STATUS[last.status] || words(last.status),
      dayType: last.dayType ? words(last.dayType) : "",
      firstIn, lastOut,
      hours: sessions.reduce((t, x) => t + (Number(x.working_hours) || 0), 0),
      overtime: sessions.reduce((t, x) => t + (Number(x.overtime) || 0), 0),
      late: sessions.some((x) => x.late),
      // With an attendance policy the punch-out sets earlyDeparture (with its
      // grace period). Without one nothing sets it, so a punch-out before the
      // shift end counts as leaving early.
      early: sessions.some((x) => x.earlyDeparture)
        || (!sessions.some((x) => x.attendancePolicyId) && earlyBy != null && earlyBy > 0 && ATTENDANCE_STATUS[last.status] === "Present"),
      lateBy, earlyBy,
      autoOut: sessions.some((x) => x.autoPunchedOut),
      leaveType: last.leaveType?.leaveName || "",
    });
  }
  days.sort((a, b) => nameOf(a.emp).localeCompare(nameOf(b.emp)) || a.date.localeCompare(b.date));
  return days;
};

const personCols: Col[] = [{ header: "Employee ID", width: 14 }, { header: "Name", width: 24 }];
const person = (d: any) => [empId(d.emp), nameOf(d.emp) || `#${d.empIdNum}`];
const shiftLabel = (s: any) => (s ? `${s.shiftName || "Shift"} (${String(s.startTime).slice(0, 5)}–${String(s.endTime).slice(0, 5)})` : "");

const attendanceSummarySheet = (wb: ExcelJS.Workbook, r: any) => {
  const per = new Map<number, any>();
  r.employees.forEach((e: any) => per.set(Number(e.id), { present: 0, absent: 0, leave: 0, half: 0, late: 0, early: 0, hours: 0, overtime: 0 }));
  for (const d of r.days) {
    const b = per.get(d.empIdNum);
    if (!b) continue;
    if (d.status === "Present") b.present++;
    else if (d.status === "Absent") b.absent++;
    else if (d.status === "On Leave") b.leave++;
    if (d.last.dayType === "half_day") b.half++;
    if (d.late) b.late++;
    if (d.early) b.early++;
    b.hours += d.hours;
    b.overtime += d.overtime;
  }
  addTable(wb, "Attendance Summary", [
    ...personCols, { header: "Role", width: 12 }, { header: "Shift", width: 26 },
    { header: "Present Days", width: 13, fmt: "int" }, { header: "Absent Days", width: 12, fmt: "int" },
    { header: "Leave Days", width: 11, fmt: "int" }, { header: "Half Days", width: 10, fmt: "int" },
    { header: "Late Days", width: 10, fmt: "int" }, { header: "Early Leaving Days", width: 17, fmt: "int" },
    { header: "Total Hours", width: 12, fmt: "num" }, { header: "Avg Hours / Present Day", width: 21, fmt: "num" },
    { header: "Overtime Hours", width: 14, fmt: "num" },
  ], r.employees.map((e: any) => {
    const b = per.get(Number(e.id));
    const shift = e.shiftId ? r.shiftById?.get(Number(e.shiftId)) : null;
    return [
      empId(e), nameOf(e), words(e.role), shiftLabel(shift), b.present, b.absent, b.leave, b.half, b.late, b.early,
      round2(b.hours), b.present ? round2(b.hours / b.present) : null, round2(b.overtime),
    ];
  }), "No employees in this company / period.");
};

const dailySheet = (wb: ExcelJS.Workbook, r: any) =>
  addTable(wb, "Daily Attendance", [
    ...personCols, { header: "Date", width: 13, fmt: "date" }, { header: "Status", width: 14 }, { header: "Day Type", width: 12 },
    { header: "First Punch In", width: 21, fmt: "datetime" }, { header: "Last Punch Out", width: 21, fmt: "datetime" },
    { header: "Working Hours", width: 14, fmt: "num" }, { header: "Late", width: 7 }, { header: "Left Early", width: 10 },
    { header: "Overtime Hours", width: 14, fmt: "num" }, { header: "Leave Type", width: 16 }, { header: "Sessions", width: 9, fmt: "int" },
  ], r.days.map((d: any) => [
    ...person(d), dateOnly(d.date), d.status, d.dayType, istDateTime(d.firstIn), istDateTime(d.lastOut),
    d.hours ? round2(d.hours) : null, d.late ? "Yes" : "No", d.early ? "Yes" : "No",
    d.overtime ? round2(d.overtime) : null, d.leaveType, d.sessions.length,
  ]), "No attendance marked in this period.");

const lateSheet = (wb: ExcelJS.Workbook, r: any) =>
  addTable(wb, "Late Arrivals", [
    ...personCols, { header: "Date", width: 13, fmt: "date" }, { header: "Shift", width: 26 },
    { header: "Shift Start", width: 11, fmt: "time" }, { header: "Punch In", width: 21, fmt: "datetime" },
    { header: "Late By (min)", width: 13, fmt: "int" }, { header: "Punch Out", width: 21, fmt: "datetime" },
    { header: "Working Hours", width: 14, fmt: "num" }, { header: "Status", width: 12 },
  ], r.days.filter((d: any) => d.late).map((d: any) => [
    ...person(d), dateOnly(d.date), shiftLabel(d.shift), shiftTime(d.shift?.startTime), istDateTime(d.firstIn),
    d.lateBy, istDateTime(d.lastOut), d.hours ? round2(d.hours) : null, d.status,
  ]), "No late arrivals in this period.");

const earlySheet = (wb: ExcelJS.Workbook, r: any) =>
  addTable(wb, "Early Leaving", [
    ...personCols, { header: "Date", width: 13, fmt: "date" }, { header: "Shift", width: 26 },
    { header: "Shift End", width: 11, fmt: "time" }, { header: "Punch Out", width: 21, fmt: "datetime" },
    { header: "Left Early By (min)", width: 17, fmt: "int" }, { header: "Punch In", width: 21, fmt: "datetime" },
    { header: "Working Hours", width: 14, fmt: "num" }, { header: "Auto Punch-out", width: 14 }, { header: "Day Type", width: 12 },
  ], r.days.filter((d: any) => d.early).map((d: any) => [
    ...person(d), dateOnly(d.date), shiftLabel(d.shift), shiftTime(d.shift?.endTime), istDateTime(d.lastOut),
    d.earlyBy, istDateTime(d.firstIn), d.hours ? round2(d.hours) : null, d.autoOut ? "Yes" : "No", d.dayType,
  ]), "No one left early in this period.");

const overtimeSheet = (wb: ExcelJS.Workbook, r: any) =>
  addTable(wb, "Overtime", [
    ...personCols, { header: "Date", width: 13, fmt: "date" }, { header: "Shift", width: 26 },
    { header: "Punch In", width: 21, fmt: "datetime" }, { header: "Punch Out", width: 21, fmt: "datetime" },
    { header: "Working Hours", width: 14, fmt: "num" }, { header: "Overtime Hours", width: 14, fmt: "num" },
  ], r.days.filter((d: any) => d.overtime > 0).map((d: any) => [
    ...person(d), dateOnly(d.date), shiftLabel(d.shift), istDateTime(d.firstIn), istDateTime(d.lastOut),
    round2(d.hours), round2(d.overtime),
  ]), "No overtime in this period.");

const detailedSheet = (wb: ExcelJS.Workbook, r: any) => {
  const people = new Map<number, any>(r.employees.map((e: any) => [Number(e.id), e]));
  const sessionNo = new Map<string, number>();
  // Latest session of each person-day — only it can be "left early".
  const lastIdOfDay = new Map<string, number>();
  for (const a of r.attendance) {
    const k = `${a.employee_id}|${String(a.date).slice(0, 10)}`;
    lastIdOfDay.set(k, Math.max(lastIdOfDay.get(k) ?? 0, Number(a.id)));
  }
  const rows = [...r.attendance]
    .sort((a: any, b: any) => nameOf(people.get(Number(a.employee_id))).localeCompare(nameOf(people.get(Number(b.employee_id))))
      || String(a.date).localeCompare(String(b.date)) || Number(a.id) - Number(b.id))
    .map((a: any) => {
      const emp = people.get(Number(a.employee_id));
      const k = `${a.employee_id}|${String(a.date).slice(0, 10)}`;
      sessionNo.set(k, (sessionNo.get(k) || 0) + 1);
      const geo = a.geoFencingEnabled
        ? a.geoFencingVerified ? "Inside" : "Outside"
        : "Not required";
      const photo = a.attendancePhoto ? { text: "View photo", hyperlink: String(a.attendancePhoto) } : "";
      // Same rule as the Early Leaving report (policy flag, else before shift end).
      const shift = emp?.shiftId ? r.shiftById?.get(Number(emp.shiftId)) : null;
      const sStart = hmToMin(shift?.startTime), sEnd = hmToMin(shift?.endTime), outMin = istMinutes(a.punch_out);
      const leftEarly = !!a.earlyDeparture || (lastIdOfDay.get(k) === Number(a.id) && !a.attendancePolicyId && sEnd != null && sStart != null && sEnd > sStart && outMin != null && outMin < sEnd && ATTENDANCE_STATUS[a.status] === "Present");
      return [
        empId(emp), nameOf(emp) || `#${a.employee_id}`, dateOnly(a.date), sessionNo.get(k),
        istDateTime(a.punch_in), istDateTime(a.punch_out), a.working_hours != null ? round2(Number(a.working_hours)) : null,
        ATTENDANCE_STATUS[a.status] || words(a.status), a.dayType ? words(a.dayType) : "",
        a.late ? "Yes" : "No", leftEarly ? "Yes" : "No",
        a.locationNameIn || "", a.locationNameOut || "", geo,
        a.geoFenceDistance != null ? Math.round(Number(a.geoFenceDistance)) : null,
        a.attendanceSource === "REGULARIZATION" ? "Regularized" : "Normal",
        a.autoPunchedOut ? "Yes" : "No", a.statusReason || "", photo,
      ];
    });
  addTable(wb, "Punch Log", [
    ...personCols, { header: "Date", width: 13, fmt: "date" }, { header: "Session", width: 9, fmt: "int" },
    { header: "Punch In", width: 21, fmt: "datetime" }, { header: "Punch Out", width: 21, fmt: "datetime" },
    { header: "Hours", width: 8, fmt: "num" }, { header: "Status", width: 13 }, { header: "Day Type", width: 12 },
    { header: "Late", width: 7 }, { header: "Left Early", width: 10 },
    { header: "Punch-in Location", width: 30 }, { header: "Punch-out Location", width: 30 },
    { header: "Geofence", width: 13 }, { header: "Distance from Office (m)", width: 21, fmt: "int" },
    { header: "Source", width: 12 }, { header: "Auto Punch-out", width: 14 }, { header: "Note", width: 34 }, { header: "Punch-in Photo", width: 14 },
  ], rows, "No punches in this period.");
};

const leavesSheet = (wb: ExcelJS.Workbook, r: any) => {
  const people = new Map<number, any>(r.employees.map((e: any) => [Number(e.id), e]));
  addTable(wb, "Leaves", [
    { header: "Employee ID", width: 14 }, { header: "Name", width: 24 }, { header: "Leave Type", width: 18 },
    { header: "From", width: 13, fmt: "date" }, { header: "To", width: 13, fmt: "date" }, { header: "Days", width: 7, fmt: "num" },
    { header: "Status", width: 12 }, { header: "Reason", width: 40 }, { header: "Applied On", width: 21, fmt: "datetime" },
  ], r.leaves.map((l: any) => {
    const emp = people.get(Number(l.employee_id));
    const from = dateOnly(l.from_date), to = dateOnly(l.to_date);
    const days = l.chargedDays != null ? Number(l.chargedDays)
      : l.leave_type === "half_day" ? 0.5
      : from && to ? Math.round((to.getTime() - from.getTime()) / 86400000) + 1 : null;
    return [
      empId(emp), nameOf(emp) || `#${l.employee_id}`, l.leaveTypeRef?.leaveName || words(l.leave_type),
      from, to, days, words(l.status), l.reason || "", istDateTime(l.createdAt),
    ];
  }), "No leave requests in this period.");
};

const meetingsSheet = (wb: ExcelJS.Workbook, r: any) => {
  const people = new Map<number, any>(r.employees.map((e: any) => [Number(e.id), e]));
  addTable(wb, "Meetings", [
    { header: "Employee ID", width: 14 }, { header: "Employee", width: 22 }, { header: "Client Company", width: 24 },
    { header: "Contact Person", width: 20 }, { header: "Contact Mobile", width: 15 }, { header: "Purpose", width: 13 },
    { header: "Scheduled", width: 21, fmt: "datetime" }, { header: "Started", width: 21, fmt: "datetime" },
    { header: "Ended", width: 21, fmt: "datetime" }, { header: "Duration (min)", width: 14, fmt: "int" },
    { header: "Distance (km)", width: 13, fmt: "num" }, { header: "Status", width: 13 },
  ], r.meetings.map((m: any) => {
    const emp = people.get(Number(m.userId));
    const c = m.MeetingCompany || m.meetingCompany || {};
    const mins = m.meetingTimeIn && m.meetingTimeOut ? Math.round((new Date(m.meetingTimeOut).getTime() - new Date(m.meetingTimeIn).getTime()) / 60000) : null;
    const km = m.legDistance != null && m.legDistance !== "" ? Number(m.legDistance) : null;
    return [
      empId(emp), nameOf(emp) || `#${m.userId}`, c.companyName || "", c.personName || "", c.mobileNumber || "",
      MEETING_PURPOSE[m.meetingPurpose] || words(m.meetingPurpose),
      istDateTime(m.scheduledTime), istDateTime(m.meetingTimeIn), istDateTime(m.meetingTimeOut),
      mins, km != null && !isNaN(km) ? round2(km) : null, MEETING_STATUS[m.status] || words(m.status),
    ];
  }), "No client meetings in this period.");
};

const tasksSheet = (wb: ExcelJS.Workbook, r: any) => {
  const people = new Map<number, any>(r.employees.map((e: any) => [Number(e.id), e]));
  const now = Date.now();
  addTable(wb, "Tasks", [
    { header: "Task", width: 34 }, { header: "Assigned To", width: 22 }, { header: "Assigned By", width: 22 },
    { header: "Priority", width: 10 }, { header: "Status", width: 13 }, { header: "Due Date", width: 13, fmt: "date" },
    { header: "Completed On", width: 21, fmt: "datetime" }, { header: "Overdue", width: 9 }, { header: "Created On", width: 21, fmt: "datetime" },
  ], r.tasks.map((t: any) => {
    const overdue = !!(t.dueDate && !["completed", "cancelled"].includes(t.status) && new Date(t.dueDate).getTime() < now);
    return [
      t.title || "", nameOf(people.get(Number(t.assignedTo))) || (t.assignedTo ? `#${t.assignedTo}` : ""),
      nameOf(people.get(Number(t.assignedBy))) || (t.assignedBy ? `#${t.assignedBy}` : ""),
      words(t.priority), TASK_STATUS[t.status] || words(t.status), dateOnly(t.dueDate),
      istDateTime(t.completedAt), overdue ? "Yes" : "No", istDateTime(t.createdAt),
    ];
  }), "No tasks in this period.");
};

const expensesSheet = (wb: ExcelJS.Workbook, r: any) => {
  const people = new Map<number, any>(r.employees.map((e: any) => [Number(e.id), e]));
  addTable(wb, "Expenses", [
    { header: "Employee ID", width: 14 }, { header: "Name", width: 22 }, { header: "Title", width: 26 },
    { header: "Category", width: 16 }, { header: "Amount", width: 13, fmt: "money" }, { header: "Expense Date", width: 13, fmt: "date" },
    { header: "Manager / Admin", width: 18 }, { header: "Final Approval", width: 18 }, { header: "Description", width: 34 },
  ], r.expenses.map((e: any) => {
    const emp = people.get(Number(e.userId));
    return [
      empId(emp), nameOf(emp) || `#${e.userId}`, e.title || "", words(e.category),
      money(e.total_amount ?? e.amount), dateOnly(e.date || e.createdAt),
      APPROVAL[e.approvedByAdmin] || words(e.approvedByAdmin), APPROVAL[e.approvedBySuperAdmin] || words(e.approvedBySuperAdmin),
      e.description || "",
    ];
  }), "No expense claims in this period.");
};

const salesOrdersSheet = (wb: ExcelJS.Workbook, r: any) => {
  const people = new Map<number, any>(r.employees.map((e: any) => [Number(e.id), e]));
  addTable(wb, "Sales Orders", [
    { header: "Sales Order #", width: 16 }, { header: "Reference #", width: 16 }, { header: "Customer", width: 28 },
    { header: "Created By", width: 22 }, { header: "Status", width: 13 }, { header: "Moved to Proforma", width: 17 },
    { header: "Created On", width: 21, fmt: "datetime" },
  ], r.quotations.map((q: any) => [
    q.quotationNumber || `#${q.id}`, q.referenceNumber || "", q.customerName || "",
    nameOf(people.get(Number(q.userId))) || `#${q.userId}`, words(q.status), q.isConsumed ? "Yes" : "No", istDateTime(q.createdAt),
  ]), "No sales orders in this period.");
};

const invoicesSheet = (wb: ExcelJS.Workbook, r: any) => {
  const people = new Map<number, any>(r.employees.map((e: any) => [Number(e.id), e]));
  addTable(wb, "Invoices", [
    { header: "Invoice #", width: 16 }, { header: "Type", width: 11 }, { header: "Customer", width: 28 },
    { header: "Sales Order #", width: 16 }, { header: "Created By", width: 22 }, { header: "Status", width: 13 },
    { header: "Invoice Date", width: 13, fmt: "date" }, { header: "Created On", width: 21, fmt: "datetime" },
  ], r.invoices.map((i: any) => [
    i.invoiceNumber || `#${i.id}`, i.status === "draft" ? "Proforma" : "Invoice", i.customerName || "", i.quotationNumber || "",
    nameOf(people.get(Number(i.userId))) || `#${i.userId}`, words(i.status), dateOnly(i.invoiceDate), istDateTime(i.createdAt),
  ]), "No proforma invoices or invoices in this period.");
};

const summarySheet = (wb: ExcelJS.Workbook, r: any, companyName: string, from: string, to: string, locked: Set<ModuleKey>) => {
  const ws = wb.addWorksheet("Summary");
  ws.columns = [{ width: 36 }, { width: 22 }];
  const section = (title: string) => {
    const row = ws.addRow([title]);
    ws.mergeCells(row.number, 1, row.number, 2);
    row.getCell(1).font = { bold: true, color: { argb: "FFFFFFFF" }, size: 12 };
    row.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: BRAND } };
    row.height = 22;
  };
  const metric = (label: string, value: any, fmt?: string) => {
    const row = ws.addRow([label, value ?? "—"]);
    row.getCell(1).font = { bold: true };
    row.getCell(2).alignment = { horizontal: "right" };
    if (fmt && typeof value === "number") row.getCell(2).numFmt = fmt;
    row.eachCell((c) => { c.border = { bottom: THIN }; });
  };
  const pct = (a: number, b: number) => (b > 0 ? a / b : null);

  const days = new Map<string, any>();
  for (const a of [...r.attendance].sort((x: any, y: any) => Number(x.id) - Number(y.id))) days.set(`${a.employee_id}|${String(a.date).slice(0, 10)}`, a);
  const statuses = [...days.values()].map((a) => ATTENDANCE_STATUS[a.status] || a.status);
  const present = statuses.filter((s) => s === "Present").length;
  const absent = statuses.filter((s) => s === "Absent").length;
  const leaveDays = statuses.filter((s) => s === "On Leave").length;
  const lateDays = new Set(r.attendance.filter((a: any) => a.late).map((a: any) => `${a.employee_id}|${String(a.date).slice(0, 10)}`)).size;

  section("Report");
  metric("Company", companyName);
  metric("Period", `${from} to ${to}`);
  metric("Generated (IST)", istDateTime(new Date()), FMT.datetime);
  metric("Employees in report", r.employees.length);
  ws.addRow([]);

  section("Attendance");
  metric("Present days", present);
  metric("Absent days", absent);
  metric("Leave days", leaveDays);
  metric("Late days", lateDays);
  metric("Early leaving days", (r.days || []).filter((d: any) => d.early).length);
  metric("Overtime hours", round2((r.days || []).reduce((t: number, d: any) => t + d.overtime, 0)), FMT.num);
  metric("Attendance rate", pct(present, present + absent), "0.0%");
  metric("Punctuality rate", pct(present - lateDays, present), "0.0%");
  ws.addRow([]);

  section("Leave Requests");
  const lv = (s: string) => r.leaves.filter((l: any) => l.status === s).length;
  metric("Total", r.leaves.length);
  metric("Approved", lv("approved"));
  metric("Pending", lv("pending"));
  metric("Rejected", lv("rejected"));
  ws.addRow([]);

  if (!locked.has("meetings")) {
    section("Client Meetings");
    const done = r.meetings.filter((m: any) => ["completed", "out"].includes(m.status)).length;
    metric("Total", r.meetings.length);
    metric("Completed", done);
    metric("Completion rate", pct(done, r.meetings.length), "0.0%");
    ws.addRow([]);
  }

  section("Tasks");
  const tk = (s: string) => r.tasks.filter((t: any) => t.status === s).length;
  const overdue = r.tasks.filter((t: any) => t.dueDate && !["completed", "cancelled"].includes(t.status) && new Date(t.dueDate).getTime() < Date.now()).length;
  metric("Total", r.tasks.length);
  metric("Completed", tk("completed"));
  metric("In progress", tk("in_progress"));
  metric("Overdue", overdue);
  metric("Completion rate", pct(tk("completed"), r.tasks.length), "0.0%");
  ws.addRow([]);

  if (!locked.has("expenses")) {
    section("Expenses");
    const total = r.expenses.reduce((s: number, e: any) => s + (money(e.total_amount ?? e.amount) || 0), 0);
    const approved = r.expenses.filter((e: any) => e.approvedBySuperAdmin === "accepted");
    metric("Claims", r.expenses.length);
    metric("Total amount", round2(total), FMT.money);
    metric("Approved amount", round2(approved.reduce((s: number, e: any) => s + (money(e.total_amount ?? e.amount) || 0), 0)), FMT.money);
    metric("Pending claims", r.expenses.filter((e: any) => e.approvedBySuperAdmin === "pending").length);
    ws.addRow([]);
  }

  if (!locked.has("salesOrders")) {
    section("Sales");
    metric("Sales orders", r.quotations.length);
    metric("Proforma invoices", r.invoices.filter((i: any) => i.status === "draft").length);
    metric("Invoices", r.invoices.filter((i: any) => i.status !== "draft").length);
  }
  return ws;
};

const BUILDERS: Record<Exclude<ModuleKey, "summary">, (wb: ExcelJS.Workbook, r: any) => void> = {
  attendance: attendanceSummarySheet,
  attendanceDaily: dailySheet,
  lateArrivals: lateSheet,
  earlyLeaving: earlySheet,
  overtime: overtimeSheet,
  attendanceDetailed: detailedSheet,
  leaves: leavesSheet,
  meetings: meetingsSheet,
  tasks: tasksSheet,
  expenses: expensesSheet,
  salesOrders: salesOrdersSheet,
  invoices: invoicesSheet,
};

const safe = (s: string) => String(s).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "Report";

export const download = async (caller: Caller, query: any) => {
  const raw = String(query?.modules || "all").trim();
  const asked = raw === "all" ? [...MODULE_KEYS] : raw.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = asked.filter((k) => !MODULE_KEYS.includes(k));
  if (unknown.length) throw new ServiceError(`Unknown report module(s): ${unknown.join(", ")}. Use: ${MODULE_KEYS.join(", ")} or all`);
  if (asked.length === 0) throw new ServiceError("Choose at least one report");

  const { report, lockedByPlan, companyName, fromDate, toDate } = await load(caller, query);
  const modules = (asked as ModuleKey[]).filter((k) => !lockedByPlan.has(k));
  if (modules.length === 0) throw new ServiceError("These reports are not included in your plan", 403);

  const wb = new ExcelJS.Workbook();
  wb.creator = "SalesVera";
  wb.created = new Date();
  // Keep the page's order, summary first.
  for (const m of MODULES) {
    if (!modules.includes(m.key)) continue;
    if (m.key === "summary") summarySheet(wb, report, companyName, fromDate, toDate, lockedByPlan);
    else BUILDERS[m.key](wb, report);
  }

  const label = raw === "all" ? "All-Reports" : modules.length === 1 ? MODULES.find((m) => m.key === modules[0])!.title : `${modules.length}-Reports`;
  const filename = `SalesVera_${safe(companyName)}_${safe(label)}_${fromDate}_to_${toDate}.xlsx`;
  const body = Buffer.from(await wb.xlsx.writeBuffer());
  return { filename, body, modules, skippedByPlan: (asked as ModuleKey[]).filter((k) => lockedByPlan.has(k)) };
};
