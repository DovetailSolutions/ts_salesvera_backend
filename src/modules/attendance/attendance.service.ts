import { Op, fn, col, where as sqlWhere, QueryTypes } from "sequelize";
import { employeeIdSearchConditions } from "../shared/employeeIdSearch";
import { dropFellowAdmins, dropDeletedUserIds } from "../shared/userHierarchy";
import { getObjectFromSpaces, SpacesFile } from "../../config/spaces";
import { Readable } from "stream";
import * as XLSX from "xlsx";
import { ServiceError } from "../shared/serviceError";
import { getCompanyScopedChildUserIds, getCompanyScopedChildUserIdsFast } from "../shared/userHierarchy";
import { getISTDateString, parseISTTime, formatISTTime } from "../shared/dateUtils";
import { haversineMeters } from "../shared/geo";
import { checkUserGeoFencing } from "../geoFencing/geoFencing.service";
import { findEffectiveVehicleAllowanceRateForDate } from "../company/company.service";
import * as AttendanceRepo from "./attendance.repository";
import { isValidCoordinate, recordTravelSegment, calculateDrivingDistanceKm, parseDistanceStringToKm, getSalesPersonTravelSummary, getSalesPersonTravelSummaryRange, isPlausibleLeg, TRAVEL_STATUS, RECALCULABLE_STATUSES, FINAL_ALLOWANCE_STATUSES, isClosedDay as isClosedTravelDay, OPEN_SESSION_STATUSES } from "./travelDistance.service";
import { resolveCompanyId } from "../../config/tokenCheck";
import { canRecalculateAfterCorrection, punchOutGpsPredatesLastMeeting } from "./travelCorrection.rules";
import { resolveAttendanceLocationName } from "./locationName.service";
import { Attendance, Meeting, MeetingUser, Company, SalesPersonTravelLog, User, Leave, CompanyLeave, EmployeeExtraDetails, EmployeeLeaveTypeBalance, sequelize } from "../../config/dbConnection";
import * as AttendanceSecurity from "../attendanceSecurity/attendanceSecurity.service";
import { resolvePolicy, shiftWindowOn, getMyPolicySummary } from "../attendancePolicy/attendancePolicy.service";
import { classifyAttendanceDay } from "../attendancePolicy/attendancePolicy.classifier";
import { isFlexibleTiming } from "../attendancePolicy/attendancePolicy.config";
import { recordCompOffForDay } from "../compOff/compOff.service";
import { isLateArrival } from "./lateArrival.rules";
import { INACTIVE_USER_STATUSES, onRoster, deactivatedFrom } from "./attendanceRoster.rules";
import { countLeaveRequestDays, inferLegacyLeaveTypeEnum, isUnpaidLeaveType, resolveLeaveTypeBalance } from "../leave/leave.service";

// ============================================================
// Attendance service — validation + orchestration. Byte-for-byte port of the
// previous getAttendance/markAttendancePresent/bulkMarkAttendance/
// userAttendance/AttendanceBook (admin.ts) and AttendancePunchIn/
// AttendancePunchOut/getDayTypeFromWorkingHours/getTodayAttendance/
// AttendanceList (user.ts) controller bodies.
// ============================================================

const getPagination = (query: any) => {
  const page = Number(query.page || 1);
  const limit = Number(query.limit || 10);
  const offset = (page - 1) * limit;
  return { page, limit, offset };
};

// ---- Admin/team-scoped ----

// Team Attendance (/attendance-management) lists field staff only: admins,
// owners ("user") and super_admin are left out of the list AND the summary
// counts, so an owner's view doesn't show their admins as absent staff.
const NON_STAFF_ROLES = ["admin", "user", "super_admin"];
const onlyStaffIds = async (ids: number[]): Promise<number[]> => {
  if (!ids.length) return [];
  const rows = await (User as any).findAll({
    // Employees the owner deleted don't appear in team attendance. FIX: nor
    // do deactivated ones — they can't punch in, so today's list and the
    // summary showed them as absent.
    where: { id: { [Op.in]: ids }, role: { [Op.notIn]: NON_STAFF_ROLES }, status: { [Op.notIn]: INACTIVE_USER_STATUSES } },
    attributes: ["id"],
  });
  const keep = new Set(rows.map((r: any) => Number(r.id)));
  return ids.filter((id) => keep.has(Number(id)));
};

// A month register keeps a deactivated person only for a month in which they
// have attendance (their past days stay for payroll); see attendanceRoster.rules.
const dropDeactivatedWithoutAttendance = async (ids: number[], startDate: string, endDate: string): Promise<number[]> => {
  if (!ids.length) return ids;
  const inactive: any[] = await (User as any).findAll({
    where: { id: { [Op.in]: ids }, status: "deActive" },
    attributes: ["id"],
    raw: true,
  });
  if (!inactive.length) return ids;
  const withDays: any[] = await (Attendance as any).findAll({
    where: { employee_id: { [Op.in]: inactive.map((r) => r.id) }, date: { [Op.between]: [startDate, endDate] } },
    attributes: ["employee_id"],
    group: ["employee_id"],
    raw: true,
  });
  const hasDays = new Set(withDays.map((r) => Number(r.employee_id)));
  const drop = new Set(inactive.map((r) => Number(r.id)).filter((id) => !onRoster("deActive", { hasAttendanceInRange: hasDays.has(id) })));
  return ids.filter((id) => !drop.has(Number(id)));
};

export const getAttendance = async (loggedInId: number, callerCompanyId: number | null, query: any) => {
  const { page, limit, offset } = getPagination(query);
  // FIX: was getAllChildUserIds — a pure who-created-whom walk with no notion
  // of company, so an admin/manager assigned to more than one company (via
  // CompanyAdmin/CompanyManager + switch-company) kept seeing the OTHER
  // company's employees in today's list after switching. Scoped to the
  // company they're currently acting in; callers with no resolvable company
  // context get the unfiltered hierarchy exactly as before.
  // PERF: fast (level-batched) variant — same output, fewer DB round-trips.
  // Only this call site was switched; every other caller of
  // getCompanyScopedChildUserIds is untouched.
  let childIds = await onlyStaffIds(await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId)));
  // FIX: was new Date().toISOString().slice(0, 10) — toISOString() converts
  // to UTC first, which rolls the calendar day backward for any real-world
  // IST time before ~05:30 (e.g. 2:30 AM IST still reports yesterday's
  // date), so this "today" attendance list would silently show yesterday's
  // completed data as "today" in the early morning. getISTDateString()
  // computes the IST calendar date via explicit +5:30 offset arithmetic
  // instead, so it's correct regardless of the server's OS timezone.
  const todayDateOnly = getISTDateString();
  const search = String(query?.search || "").trim();

  // ?status=present|leave|absent — the summary cards' filters, matching
  // attendanceSummary's definitions (absent = neither present nor on leave).
  const status = String(query?.status || "").trim();
  if (status && !["present", "leave", "absent"].includes(status)) {
    throw new ServiceError("status must be present, leave or absent");
  }
  if (status && childIds.length) {
    if (status === "present") {
      childIds = await AttendanceRepo.findPresentTodayIds(childIds, todayDateOnly);
    } else if (status === "leave") {
      childIds = await AttendanceRepo.findOnLeaveTodayIds(childIds, todayDateOnly);
    } else {
      const [presentIds, leaveIds] = await Promise.all([
        AttendanceRepo.findPresentTodayIds(childIds, todayDateOnly),
        AttendanceRepo.findOnLeaveTodayIds(childIds, todayDateOnly),
      ]);
      const notAbsent = new Set([...presentIds, ...leaveIds]);
      childIds = childIds.filter((id) => !notAbsent.has(Number(id)));
    }
  }
  const allUserIds = [loggedInId, ...childIds];

  const { rows, count } = await AttendanceRepo.findTeamAttendanceToday({
    allUserIds,
    excludeUserId: loggedInId,
    todayDateOnly,
    limit,
    offset,
    search: buildSearchFilter(search),
  });

  return {
    data: rows,
    pagination: {
      totalRecords: count,
      totalPages: Math.ceil(count / limit),
      currentPage: page,
      limit,
    },
  };
};

// FIX: "leaveReject" used to be in this set, which meant a REJECTED leave
// request blocked correcting that day's attendance with the exact same
// "reject/cancel the leave first" message — nonsensical, since a rejected
// leave has nothing active left to cancel. Only a currently-active leave
// commitment ("leave" = pending, "leaveApproved" = approved) should require
// going through leave-cancellation first; a rejected one is just a normal
// day again and should be freely correctable like any other.
const LEAVE_STATUSES = ["leave", "leaveApproved"];

// The single "Mark Attendance" action's outcome vocabulary — deliberately a
// small fixed set of machine-friendly values (not bulk's free-text CSV
// words) since this is driven by a UI dropdown, not a spreadsheet cell.
// "leave" always requires a companyLeaveId (which specific configured type).
const MARK_ATTENDANCE_STATUSES = ["present", "half_day", "absent", "leave"] as const;
type MarkAttendanceStatus = (typeof MARK_ATTENDANCE_STATUSES)[number];

// Statuses that mean "showed up" — only these are gated by the shift-start
// window and only these get shift-derived punch data at all.
const SHOWED_UP_STATUSES: MarkAttendanceStatus[] = ["present", "half_day"];

export const markAttendancePresent = async (loggedInId: number, callerCompanyId: number | null, body: any) => {
  const { employeeId, date, punchIn, companyLeaveId } = body || {};
  const status: MarkAttendanceStatus = MARK_ATTENDANCE_STATUSES.includes(body?.status) ? body.status : "present";

  if (!employeeId) throw new ServiceError("employeeId is required");
  if (status === "leave" && !companyLeaveId) {
    throw new ServiceError("companyLeaveId is required when marking a specific leave type");
  }

  // Team members only — covers any employee/manager (or deeper) under this admin/manager.
  // FIX: was getAllChildUserIds — the unscoped hierarchy let an admin/manager
  // assigned to two companies mark attendance for the OTHER company's staff
  // while acting in this one. Scoped to the company they're currently acting
  // in (callerCompanyId, the same one already used for leave types below);
  // no resolvable company context falls back to the previous behavior.
  const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, callerCompanyId));
  if (!childIds.includes(Number(employeeId))) {
    throw new ServiceError("You can only mark attendance for your own team members");
  }

  let leaveTypeRow: any = null;
  if (status === "leave") {
    if (!callerCompanyId) throw new ServiceError("No company context — cannot resolve this company's leave types");
    leaveTypeRow = await AttendanceRepo.findCompanyLeaveById(Number(companyLeaveId), callerCompanyId);
    if (!leaveTypeRow) throw new ServiceError("companyLeaveId is not a leave type configured for your company");
  }

  // FIX: fallback was new Date().toISOString().slice(0, 10) — toISOString()
  // converts to UTC first, rolling the calendar day backward for any
  // real-world IST time before ~05:30, so an admin marking "today's"
  // attendance in the early morning would silently record it against
  // yesterday. getISTDateString() computes the IST calendar date via
  // explicit +5:30 offset arithmetic instead, correct regardless of OS tz.
  const attendanceDate = date ? String(date).slice(0, 10) : getISTDateString();

  const employee = (await AttendanceRepo.findEmployeeById(Number(employeeId))) as any;
  const shift = employee?.shiftId ? await AttendanceRepo.findShiftById(employee.shiftId) : null;
  const company = shift?.companyId ? await AttendanceRepo.findCompanyById(shift.companyId) : null;

  // Shift-start gate — only meaningful for a "showed up" outcome on
  // "today": marking someone present/half-day for a past date is a
  // correction, not a real-time attendance event, and absent/leave never
  // involve showing up at all. Skipped entirely if the employee has no
  // assigned shift.
  // FIX: was new Date().toISOString().slice(0, 10) — same UTC-first rollback
  // bug as above; a wrong "today" here would let the shift-start gate be
  // silently skipped (or wrongly applied) for a genuinely-today mark made
  // in the early IST morning. getISTDateString() is deployment-proof.
  const todayDateOnly = getISTDateString();
  if (SHOWED_UP_STATUSES.includes(status) && attendanceDate === todayDateOnly && isBeforeShiftWindow(shift as any, attendanceDate)) {
    throw new ServiceError(formatShiftWindowMessage(shift as any, attendanceDate, employee?.firstName));
  }

  const fields = buildMarkAttendanceFields(status, shift as any, company as any, attendanceDate, punchIn, leaveTypeRow);

  // Attendance policy may require a reason for any manual correction. The
  // row is marked "Manual: …" so automatic day classification (punch-out,
  // auto punch-out) never overrides an admin's decision.
  const markPolicy = await resolvePolicy((company as any)?.id ?? (shift as any)?.companyId ?? callerCompanyId, (shift as any)?.id ?? null, attendanceDate);
  const reasonText = typeof body?.reason === "string" ? body.reason.trim().slice(0, 180) : "";
  if (markPolicy?.config.manualCorrectionRequiresReason && !reasonText) {
    throw new ServiceError("A reason is required for manual attendance corrections under your company's attendance policy");
  }
  let manualReason = `${MANUAL_REASON_PREFIX} marked ${status.replace("_", " ")} by admin${reasonText ? ` — ${reasonText}` : ""}`;

  const existing = await AttendanceRepo.findAttendanceForDate(employeeId, attendanceDate);

  if (existing) {
    // Already on a leave-type status — don't let a routine correction
    // silently clobber it unless the admin is deliberately re-marking it as
    // a (possibly different) leave outcome. Anything else (present/half-day/
    // absent) must go through cancelling the leave first.
    if (LEAVE_STATUSES.includes(existing.status) && status !== "leave") {
      throw new ServiceError(
        `This employee is marked "${existing.status}" on ${attendanceDate}. Reject/cancel the leave first before marking ${status.replace("_", " ")}.`
      );
    }
  }

  // ── Leave balance ─────────────────────────────────────────────────────
  // A paid leave marked here is taken from the employee's balance for that
  // leave type, the same way an approved leave request is (approveLeave):
  // half-day types take 0.5, unpaid types take nothing, and it is refused
  // when not enough days remain. The reason records what was taken
  // ("(1 day from Casual Leave)") so re-marking the day another leave type
  // gives exactly that back. Days that came from a leave request are left
  // alone: that request already took them and gives them back if cancelled.
  const taken = existing && LEAVE_STATUSES.includes(existing.status) ? parseTakenLeave(existing.statusReason) : null;
  const fromLeaveRequest = !!existing && LEAVE_STATUSES.includes(existing.status) && !isManualLeaveMark(existing.statusReason);
  const takeDays = status === "leave" && !fromLeaveRequest && !isUnpaidLeaveType(leaveTypeRow)
    ? countLeaveRequestDays({ leave_type: inferLegacyLeaveTypeEnum(leaveTypeRow.leaveName), from_date: attendanceDate, to_date: attendanceDate })
    : 0;
  if (takeDays > 0) {
    manualReason = `${manualReason} (${takeDays} day${takeDays === 1 ? "" : "s"} from ${leaveTypeRow.leaveName})`;
  }

  const saved: any = await sequelize.transaction(async (t) => {
    const year = Number(attendanceDate.slice(0, 4));
    const balanceFor = async (companyLeaveId: number) => {
      let row: any = await EmployeeLeaveTypeBalance.findOne({
        where: { employeeId: Number(employeeId), companyLeaveId, year },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!row) {
        const type = companyLeaveId === leaveTypeRow?.id ? leaveTypeRow : await CompanyLeave.findByPk(companyLeaveId, { transaction: t });
        if (type) {
          await resolveLeaveTypeBalance(Number(employeeId), type, year, loggedInId);
          row = await EmployeeLeaveTypeBalance.findOne({ where: { employeeId: Number(employeeId), companyLeaveId, year }, transaction: t, lock: t.LOCK.UPDATE });
        }
      }
      return row;
    };
    // Give back what an earlier admin mark of this day took.
    if (taken && existing?.companyLeaveId) {
      const prev = await balanceFor(Number(existing.companyLeaveId));
      if (prev) {
        prev.used = Math.max(0, (prev.used || 0) - taken);
        await prev.save({ transaction: t });
      }
    }
    if (takeDays > 0) {
      const bal = await balanceFor(Number(leaveTypeRow.id));
      const remaining = bal ? (bal.allocated || 0) + (bal.carriedForward || 0) - (bal.used || 0) : 0;
      if (!bal || remaining < takeDays) {
        throw new ServiceError(
          `Not enough ${leaveTypeRow.leaveName} balance for ${employee?.firstName || "this employee"} — ${Math.max(0, remaining)} day(s) left, ${takeDays} needed`
        );
      }
      bal.used = (bal.used || 0) + takeDays;
      await bal.save({ transaction: t });
    }
    return writeMarkedAttendance(t);
  });

  // FIX: Mark Present closed the day without a travel calculation, so its
  // distance showed "Not calculated" until an admin ran Recalculate. Same
  // rule as punch-out: work it out from the saved locations (no meetings →
  // "No meetings"; no punch-out location → held for approval). Only once the
  // punch-out time has passed — a "today" mark gets the shift's end time,
  // which may still be ahead. Never touches a day already final or held.
  if (isClosedDay(saved)) {
    const withTravel = await finalizeTravelForAttendanceRow(Number(saved.id), callerCompanyId);
    if (withTravel) return withTravel;
  }
  return saved;

  async function writeMarkedAttendance(t: any) {
  if (existing) {
    existing.status = fields.status as any;
    existing.companyLeaveId = fields.companyLeaveId;
    // FIX: dayType used to be updated only inside the "no real punch yet"
    // branch below — so marking a too-short punch session "Present"
    // correctly flipped `status` to "present" but silently left `dayType`
    // stuck at whatever attendancePunchOut had classified it as (e.g.
    // "short_leave"). The Attendance Register reads dayType with HIGHER
    // display priority than status (a "short_leave"/"half_day" dayType
    // renders "S"/"HD" regardless of status — see AttendanceRegister.jsx),
    // so the UI kept showing "S" forever even though the record's status
    // genuinely was "present" — looking exactly like Mark Present "didn't
    // work". dayType is a classification of the day and must always follow
    // the admin's explicit status choice. `overtime`, unlike dayType, is a
    // computed FACT tied to actual hours worked (like working_hours) — it
    // stays paired with the real-punch-preservation branch below rather
    // than being reset to the shift-derived (always-zero) value.
    existing.dayType = fields.dayType;
    existing.statusReason = manualReason;
    // Never overwrite a real punch already on the record (e.g. the employee
    // already self-punched-in for real) — only fill in shift-derived times
    // when there's nothing there yet. Non-"showed up" outcomes (absent/
    // leave) always clear punch data — the day didn't happen that way.
    if (SHOWED_UP_STATUSES.includes(status) && existing.punch_in) {
      // keep the existing real punch_in/punch_out/working_hours/overtime as-is
    } else {
      existing.punch_in = fields.punchIn;
      existing.punch_out = fields.punchOut;
      existing.working_hours = fields.workingHours;
      existing.overtime = fields.overtime;
    }
    await existing.save({ transaction: t });
    return existing;
  }

  return Attendance.create({
    employee_id: employeeId,
    date: attendanceDate,
    punch_in: fields.punchIn,
    punch_out: fields.punchOut,
    working_hours: fields.workingHours,
    dayType: fields.dayType,
    overtime: fields.overtime,
    status: fields.status,
    companyLeaveId: fields.companyLeaveId,
    statusReason: manualReason,
  } as any, { transaction: t });
  }
};

// "Manual: marked leave by admin … (1 day from Casual Leave)" → 1. Admin
// leave marks made before balance deduction existed carry no such tag and
// never took any days, so nothing is given back for them.
const parseTakenLeave = (reason: unknown): number | null => {
  const m = String(reason || "").match(/\((\d+(?:\.\d+)?) days? from [^()]*\)$/);
  return m && isManualLeaveMark(reason) ? Number(m[1]) : null;
};
const isManualLeaveMark = (reason: unknown) => String(reason || "").startsWith(`${MANUAL_REASON_PREFIX} marked leave by admin`);

// Builds the Attendance fields for each of the single-mark outcomes:
// - present: shift-derived full day (unchanged from before this status
//   picker existed) — falls back to the caller-supplied/now punch-in with
//   no punch-out when the employee has no assigned shift at all.
// - half_day: shift-derived, but only half the shift's normal working
//   hours — a genuine partial-attendance record (punch data + working_hours),
//   not a zero-hours leave-like entry.
// - absent / leave: no punch data at all — the day didn't involve showing up.
const buildMarkAttendanceFields = (
  status: MarkAttendanceStatus,
  shift: { startTime?: string; endTime?: string; fullDayHours?: number | null; halfDayAfter?: number | null; workingHours?: number | null; companyId?: number } | null,
  company: { autoHalfDayAfter?: number | null; overtimeAllowed?: boolean | null } | null,
  attendanceDate: string,
  punchIn: any,
  leaveTypeRow: any
): {
  status: string;
  companyLeaveId: number | null;
  punchIn: Date | null;
  punchOut: Date | null;
  workingHours: number | null;
  dayType: "full_day" | "half_day" | "short_leave" | null;
  overtime: number | null;
} => {
  if (status === "absent") {
    return { status: "absent", companyLeaveId: null, punchIn: null, punchOut: null, workingHours: null, dayType: null, overtime: null };
  }

  if (status === "leave") {
    return { status: "leaveApproved", companyLeaveId: leaveTypeRow.id, punchIn: null, punchOut: null, workingHours: null, dayType: null, overtime: null };
  }

  if (status === "half_day") {
    const start = shift?.startTime ? shiftStartInstant(shift, attendanceDate) : null;
    const officeHours = shift?.workingHours && shift.workingHours > 0 ? shift.workingHours : 8;
    const halfHours = officeHours / 2;
    if (start) {
      const end = new Date(start.getTime() + halfHours * 60 * 60 * 1000);
      return { status: "present", companyLeaveId: null, punchIn: start, punchOut: end, workingHours: Number(halfHours.toFixed(2)), dayType: "half_day", overtime: 0 };
    }
    const fallbackStart = punchIn ? new Date(punchIn) : new Date();
    return { status: "present", companyLeaveId: null, punchIn: fallbackStart, punchOut: null, workingHours: null, dayType: "half_day", overtime: null };
  }

  // status === "present"
  const derived = shift?.startTime
    ? deriveShiftPunchFields(shift, company, attendanceDate)
    : { punchIn: punchIn ? new Date(punchIn) : new Date(), punchOut: null, workingHours: null, dayType: null, overtime: null };
  return { status: "present", companyLeaveId: null, ...derived };
};

export const userAttendance = async (loggedInId: number, callerCompanyId: number | null, userId: string, query: any) => {
  const employeeId = Number(userId);
  if (!Number.isInteger(employeeId) || employeeId < 0) {
    throw new ServiceError("Invalid userId");
  }

  // FIX: this previously had no ownership check at all — any caller with
  // attendance:view could pass any userId and read another team's data.
  // FIX (part 2): the ownership check used getAllChildUserIds — the unscoped
  // hierarchy — so an admin/manager assigned to more than one company could
  // still read the OTHER company's employees' history while acting in this
  // one. Scoped to the company they're currently acting in; no resolvable
  // company context keeps the previous behavior.
  const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, callerCompanyId));
  if (employeeId !== loggedInId && !childIds.includes(employeeId)) {
    throw new ServiceError("You can only view attendance of your own team members", 403);
  }

  const { page, limit, offset } = getPagination(query);
  const dateFilter = getDateFilter(query);

  const { rows, count } = await AttendanceRepo.findEmployeeAttendancePaginated(
    employeeId,
    limit,
    offset,
    dateFilter
  );

  return {
    attendance: rows,
    pagination: {
      totalRecords: count,
      totalPages: Math.ceil(count / limit),
      currentPage: page,
      limit,
    },
  };
};

const getDateFilter = (query: any) => {
  const { startDate, endDate, lastDays, today } = query;
  const filter: any = {};

  // NOTE (applies to every branch below): `date` (the column this filter is
  // applied to, in both callers) is a Sequelize DATEONLY attribute — a
  // plain Postgres DATE with no time/timezone component. Sequelize's own
  // where-clause escaping for a DATEONLY value runs it through
  // `moment(value).format("YYYY-MM-DD")`, and plain `moment()` (no
  // explicit .tz()) resolves using the *server process's OS-local
  // timezone* — verified against this repo's installed sequelize@6.37.7
  // (DATEONLY inherits ABSTRACT.escape -> stringify -> moment().format()).
  // So passing a `Date` *instant* here — even one built correctly via an
  // explicit "+05:30" offset — gets silently reformatted back through the
  // server's own OS timezone one step later when Sequelize turns it into
  // SQL: on a UTC-OS production host, an IST-midnight instant sits at
  // 18:30 UTC the *previous* day, so the filter would silently shift onto
  // the wrong day. A plain "YYYY-MM-DD" string is immune — moment's format
  // of a date-only string is an identity operation, no timezone
  // conversion at all. Every branch below therefore builds/emits plain
  // date strings, never Date instants.
  if (startDate && endDate) {
    filter[Op.between] = [String(startDate).slice(0, 10), String(endDate).slice(0, 10)];
  } else if (startDate) {
    filter[Op.gte] = String(startDate).slice(0, 10);
  } else if (endDate) {
    filter[Op.lte] = String(endDate).slice(0, 10);
  }
  if (lastDays && Number.isFinite(Number(lastDays))) {
    // FIX: was new Date() + getDate()/setDate() — OS-local calendar
    // getters/setters compute "N days ago" in the server's own timezone,
    // not India's. Deriving today's IST date string first, then stepping
    // back N days via Date.UTC (never OS-local setDate), keeps the
    // boundary correct regardless of server OS timezone. (Number.isFinite
    // guard preserves the original's "garbage input quietly does nothing
    // useful" behavior instead of throwing out of toISOString() here.)
    const istTodayStr = getISTDateString();
    const [ty, tm, td] = istTodayStr.split("-").map(Number);
    const pastDateStr = new Date(Date.UTC(ty, tm - 1, td - Number(lastDays))).toISOString().slice(0, 10);
    filter[Op.between] = [pastDateStr, istTodayStr];
  }
  if (today === "true") {
    // FIX: was new Date() + setHours(0,0,0,0)/(23,59,59,999) — setHours
    // operates in the server process's OS-local timezone. getISTDateString()
    // resolves the IST calendar date correctly regardless of OS tz, and
    // (per the NOTE above) is used directly as the DATEONLY comparison
    // value instead of being turned into a Date instant, which would
    // reintroduce the same OS-timezone dependency one step later via
    // Sequelize's own DATEONLY-to-SQL formatting.
    const istToday = getISTDateString();
    filter[Op.between] = [istToday, istToday];
  }
  return filter;
};

const generateDayMap = (totalDays: number) =>
  Object.fromEntries(Array.from({ length: totalDays }, (_, i) => [String(i + 1), "-"]));

const buildSearchFilter = (search: string) =>
  search
    ? {
        [Op.or]: [
          { firstName: { [Op.iLike]: `%${search}%` } },
          { lastName: { [Op.iLike]: `%${search}%` } },
          { email: { [Op.iLike]: `%${search}%` } },
          { phone: { [Op.iLike]: `%${search}%` } },
          // Full name, so "Neha Singh" matches first + last name together
          // (each column alone never contains the space).
          sqlWhere(fn("concat_ws", " ", col("User.firstName"), col("User.lastName")), { [Op.iLike]: `%${search.replace(/\s+/g, " ")}%` }),
          // EMP code + company Employee ID (DVT160)
          ...employeeIdSearchConditions(search),
        ],
      }
    : {};

// Team attendance summary (admin/manager view of their own child hierarchy):
// total child count, present today, on-leave today, and absent today. Built
// entirely from two batched COUNT queries (no row fetching, no per-user
// loops) so it stays fast regardless of team size:
//   - childIds resolved via the fast, level-batched hierarchy walk (same one
//     attendanceBook uses).
//   - presentToday / onLeaveToday are plain Attendance/Leave COUNT queries,
//     run in parallel.
//   - absentToday is derived (totalChild - present - onLeave), not a third
//     query — anyone not present and not on an approved leave today counts
//     as absent, including team members who haven't punched in/been marked
//     yet, which is what "Absent Today" means on a live dashboard.
export const attendanceSummary = async (userId: number, callerCompanyId: number | null) => {
  const childIds = await onlyStaffIds(await dropFellowAdmins(userId, await getCompanyScopedChildUserIdsFast(userId, callerCompanyId)));
  const totalChildCount = childIds.length;

  if (totalChildCount === 0) {
    return { totalChildCount: 0, presentTodayCount: 0, absentTodayCount: 0, onLeaveTodayCount: 0 };
  }

  const todayDateOnly = getISTDateString();

  const [presentTodayCount, onLeaveTodayCount] = await Promise.all([
    AttendanceRepo.countPresentToday(childIds, todayDateOnly),
    AttendanceRepo.countOnLeaveToday(childIds, todayDateOnly),
  ]);

  const absentTodayCount = Math.max(totalChildCount - presentTodayCount - onLeaveTodayCount, 0);

  return { totalChildCount, presentTodayCount, absentTodayCount, onLeaveTodayCount };
};

export const attendanceBook = async (userId: number, callerCompanyId: number | null, query: any) => {
  // FIX: was getAllChildUserIds — the unscoped hierarchy put the OTHER
  // company's employees into this month's register for an admin/manager
  // assigned to more than one company. Scoped to the company they're
  // currently acting in; no resolvable company context behaves as before.
  // PERF: uses the fast (level-batched) variant — same output as
  // getCompanyScopedChildUserIds, just fewer DB round-trips. Only this call
  // site was switched; every other caller of getCompanyScopedChildUserIds
  // is untouched.
  // Employees the owner deleted are left out of the attendance register.
  const childIds = await dropDeletedUserIds(await dropFellowAdmins(userId, await getCompanyScopedChildUserIdsFast(userId, callerCompanyId)));

  if (!childIds.length) {
    throw new ServiceError("No child users found");
  }

  // FIX: month/year defaults were new Date().getMonth()/getFullYear() (OS-
  // local getters), and startDate/endDate were built via the multi-arg
  // Date constructor (also OS-local-interpreted) — only correct here
  // because this dev machine's OS timezone happens to be IST, not
  // guaranteed on the production host. Deriving "now" in IST first via
  // explicit offset arithmetic, then building month boundaries with
  // Date.UTC (shifted back by the same offset), is deployment-proof.
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIST = new Date(Date.now() + IST_OFFSET_MS);
  // An out-of-range month used to reach the DB as "Invalid date" and a
  // non-numeric one silently fell back to the current month.
  if (query.month !== undefined && query.month !== "") {
    const m = Number(query.month);
    if (!Number.isInteger(m) || m < 1 || m > 12) throw new ServiceError("month must be between 1 and 12");
  }
  if (query.year !== undefined && query.year !== "") {
    const y = Number(query.year);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) throw new ServiceError("year is invalid");
  }
  const month = Number(query.month) || nowIST.getUTCMonth() + 1;
  const year = Number(query.year) || nowIST.getUTCFullYear();
  const search = String(query.search || "");
  const pageNum = Math.max(1, Math.floor(Number(query.page)) || 1);
  const limitNum = Math.min(Math.max(1, Math.floor(Number(query.limit)) || 10), 200);
  const offset = (pageNum - 1) * limitNum;

  const totalDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  // FIX (part 2): startDate/endDate are compared against the `date`
  // column, a DATEONLY attribute — Sequelize's DATEONLY where-clause
  // escaping reformats whatever Date *instant* it's given via
  // `moment(value).format("YYYY-MM-DD")` using the server's OS-local
  // timezone (see the matching NOTE in getDateFilter above), so even
  // these correctly-computed IST month-boundary instants would get
  // silently shifted back a day on a UTC-OS production host. Plain
  // "YYYY-MM-DD" strings sidestep that Date-instant round-trip entirely.
  // (findUsersWithAttendanceForMonth's params still type these as `Date`
  // — cast below; it only ever forwards them into Sequelize's Op.between
  // array and never calls a Date method on them.)
  const startDateStr = `${year}-${String(month).padStart(2, "0")}-01`;
  const endDateStr = `${year}-${String(month).padStart(2, "0")}-${String(totalDays).padStart(2, "0")}`;

  // Deactivated people only for a month in which they have attendance.
  const rosterIds = await dropDeactivatedWithoutAttendance(childIds, startDateStr, endDateStr);

  const { rows: users, count: totalCount } = await AttendanceRepo.findUsersWithAttendanceForMonth({
    childIds: rosterIds,
    search: buildSearchFilter(search),
    startDate: startDateStr as unknown as Date,
    endDate: endDateStr as unknown as Date,
    limit: limitNum,
    offset,
  });

  const totalPages = Math.ceil(totalCount / limitNum);

  const formatted = users.map((u: any) => {
    const days = generateDayMap(totalDays);
    // dayType (full_day/half_day/short_leave) is a separate column from
    // status — surfaced alongside `days` so the UI can tell an admin exactly
    // what they're about to overwrite (e.g. "Sick Leave — Half Day")
    // instead of just the coarse status.
    const dayTypes: Record<string, string | null> = {};
    // Which specific company-configured leave type (if any) produced this
    // day's leave/leaveApproved status — lets the UI show "Sick Leave"
    // instead of just the generic "On Leave".
    const leaveTypes: Record<string, { id: number; name: string } | undefined> = {};
    // Late arrival (first session) / early departure (latest session) the day
    // was flagged with — so the register can show and filter them.
    const flags: Record<string, { late?: true; early?: true }> = {};

    if (u.Attendances?.length) {
      // A day can hold several punch sessions (one row each); iterate oldest
      // → newest so each day's cell ends on its LATEST row.
      [...u.Attendances].sort((x: any, y: any) => Number(x.id) - Number(y.id)).forEach((attendance: any) => {
        // FIX: was new Date(attendance.date).getDate() — attendance.date is
        // a DATEONLY value already read back as a plain "YYYY-MM-DD" string
        // (Sequelize registers a raw passthrough parser for Postgres DATE
        // columns). Round-tripping that through `new Date(...)`
        // (UTC-midnight-anchored for a date-only string) and then reading
        // the day via local getDate() only lands on the right day for
        // server OS timezones at/ahead of UTC. Slicing the day straight out
        // of the string never touches a Date object, so it can't be
        // OS-timezone-dependent.
        const day = Number(String(attendance.date).slice(8, 10));
        days[String(day)] = attendance.status ?? "-";
        if (attendance.dayType) dayTypes[String(day)] = attendance.dayType;
        if (attendance.late) flags[String(day)] = { ...(flags[String(day)] || {}), late: true };
        if (attendance.earlyDeparture) flags[String(day)] = { ...(flags[String(day)] || {}), early: true };
        if (attendance.leaveType) {
          leaveTypes[String(day)] = { id: attendance.leaveType.id, name: attendance.leaveType.leaveName };
        }
      });
    }

    return {
      id: u.id,
      employeeCode: u.employeeCode ?? null,
      // FIX: a missing last name showed as "Bindu null".
      name: [u.firstName, u.lastName].map((p: any) => String(p ?? "").trim()).filter(Boolean).join(" ") || u.email,
      email: u.email,
      dob: u.dob,
      profile: u.profile,
      role: u.role,
      days,
      dayTypes,
      leaveTypes,
      flags,
      // Day ("YYYY-MM-DD") from which a deactivated person's empty days show
      // as "DA" instead of "A"; null for everyone else.
      deactivatedFrom: deactivatedFrom(u.status, u.updatedAt),
    };
  });

  return {
    page: pageNum,
    limit: limitNum,
    totalCount,
    totalPages,
    users: formatted,
  };
};

// Flat, per-day Excel export of an admin/manager's own team's attendance —
// distinct from attendanceBook's per-employee day-matrix view, this is one
// row per attendance record so it can be opened directly as a payroll-style
// register. Scoped to childIds only (never includes the caller's own
// attendance), same ownership rule as attendanceBook/markAttendancePresent.
export const exportAttendanceReportExcel = async (loggedInId: number, callerCompanyId: number | null, query: any) => {
  // FIX: was getAllChildUserIds — the unscoped hierarchy exported the OTHER
  // company's employees (and let ?userId= target them) for an admin/manager
  // assigned to more than one company. Scoped to the company they're
  // currently acting in; no resolvable company context behaves as before.
  const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, callerCompanyId));
  if (!childIds.length) {
    throw new ServiceError("No child users found");
  }

  let employeeIds = childIds;
  if (query.userId) {
    const requestedId = Number(query.userId);
    if (!childIds.includes(requestedId)) {
      throw new ServiceError("You can only export attendance of your own team members", 403);
    }
    employeeIds = [requestedId];
  }

  const dateFilter = getDateFilter(query);
  if (Reflect.ownKeys(dateFilter).length === 0) {
    // No range given — default to the current calendar month (same default
    // attendanceBook uses) instead of dumping an employee's entire history.
    // FIX: was now.getFullYear()/getMonth() (OS-local getters) — only
    // correct here because this dev machine's OS timezone happens to be
    // IST, not guaranteed on the production host. Deriving IST year/month
    // via explicit offset arithmetic first is deployment-proof.
    // FIX (part 2): the resulting start/end used to be built as Date
    // instants — but `date` is a DATEONLY column, and Sequelize's
    // DATEONLY where-clause escaping reformats whatever Date instant it's
    // given via the server's OS-local timezone (see getDateFilter's NOTE
    // above), silently shifting the range on a non-IST host even though
    // the instants themselves were computed correctly. Plain "YYYY-MM-DD"
    // strings avoid that round-trip entirely.
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(Date.now() + IST_OFFSET_MS);
    const istYear = nowIST.getUTCFullYear();
    const istMonth = nowIST.getUTCMonth(); // 0-based
    const lastDay = new Date(Date.UTC(istYear, istMonth + 1, 0)).getUTCDate();
    const mm = String(istMonth + 1).padStart(2, "0");
    const start = `${istYear}-${mm}-01`;
    const end = `${istYear}-${mm}-${String(lastDay).padStart(2, "0")}`;
    dateFilter[Op.between] = [start, end];
  }

  const rows = await AttendanceRepo.findTeamAttendanceForReport({ employeeIds, dateFilter });

  const formatClockTime = (value: any): string => {
    if (!value) return "";
    const d = new Date(value);
    if (isNaN(d.getTime())) return "";
    // FIX: was d.getHours()/getMinutes() (OS-local getters) — would print
    // the wrong wall-clock time on a server whose OS timezone isn't IST,
    // even though punch_in/punch_out are correctly-computed instants.
    // formatISTTime shifts into IST before reading hour/minute, regardless
    // of the server's OS timezone.
    return formatISTTime(d);
  };

  const sheetRows = rows.map((row: any) => {
    const plain = row.get ? row.get({ plain: true }) : row;
    return {
      "Employee Code": plain.user?.employeeCode ?? "",
      "Employee Name": `${plain.user?.firstName ?? ""} ${plain.user?.lastName ?? ""}`.trim(),
      "Email": plain.user?.email ?? "",
      "Role": plain.user?.role ?? "",
      "Date": String(plain.date ?? "").slice(0, 10),
      "Status": plain.status ?? "",
      "Leave Type": plain.leaveType?.leaveName ?? "",
      "Punch In": formatClockTime(plain.punch_in),
      "Punch Out": formatClockTime(plain.punch_out),
      "Working Hours": plain.working_hours ?? "",
      "Day Type": plain.dayType ?? "",
      "Overtime": plain.overtime ?? "",
    };
  });

  const worksheet = XLSX.utils.json_to_sheet(
    sheetRows.length ? sheetRows : [{ "No records found for the selected range": "" }]
  );
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Attendance Report");

  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;

  return {
    buffer,
    // FIX: was new Date().toISOString().slice(0, 10) — toISOString()
    // converts to UTC first, rolling the calendar day backward for any
    // real-world IST time before ~05:30, so a report exported in the early
    // IST morning would silently get yesterday's date baked into its
    // filename. getISTDateString() is deployment-proof regardless of the
    // server's OS timezone.
    filename: `attendance-report-${getISTDateString()}.xlsx`,
  };
};

// Full-team Excel export of the Attendance Register (the attendance-
// management page's "Export Excel"). That page only ever holds one
// paginated slice of /attendance-book, so the previous browser-side export
// could only contain the employees on the current page — this builds the
// same register server-side for EVERY matching employee. Day statuses come
// from attendanceBook itself (paged at its own 200-row cap) and are mapped
// to cell codes exactly the way AttendanceRegister.jsx does, so the sheet
// matches the on-screen register; raw punch sessions come from the same
// findTeamAttendanceForReport query exportAttendanceReportExcel uses.
// Query: year, month (default: current IST month), search, role
// ("all" | "Employee" | "Manager" — the register's category filter),
// userId (optional — one team member only).
const REGISTER_EXPORT_PAGE_SIZE = 200;
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_TYPE_LABELS: Record<string, string> = { full_day: "Full Day", half_day: "Half Day", short_leave: "Short Day" };

export const exportAttendanceBookExcel = async (loggedInId: number, callerCompanyId: number | null, query: any) => {
  // Every page of the register, same search/scoping/validation as the UI.
  const users: any[] = [];
  let page = 1;
  let totalPages = 1;
  do {
    const result = await attendanceBook(loggedInId, callerCompanyId, { ...query, page, limit: REGISTER_EXPORT_PAGE_SIZE });
    users.push(...result.users);
    totalPages = result.totalPages;
    page++;
  } while (page <= totalPages);

  // Category filter — same Employee/Manager split as the register's
  // "All Roles" dropdown (role "employee" vs everything else).
  const role = String(query.role || "all");
  const categoryOf = (u: any) => (u.role === "employee" ? "Employee" : "Manager");
  let exportUsers = role === "all" ? users : users.filter((u) => categoryOf(u) === role);

  // Single-employee export (Team Attendance's "View Attendance" popup) —
  // only someone already in the caller's company-scoped register.
  let singleUser: any = null;
  if (query.userId !== undefined && query.userId !== "") {
    const requestedId = Number(query.userId);
    singleUser = exportUsers.find((u) => u.id === requestedId) ?? null;
    if (!singleUser) {
      throw new ServiceError("You can only export attendance of your own team members", 403);
    }
    exportUsers = [singleUser];
  }

  // Same month resolution as attendanceBook (which has already rejected
  // invalid month/year values above).
  const todayStr = getISTDateString();
  const month = Number(query.month) || Number(todayStr.slice(5, 7));
  const year = Number(query.year) || Number(todayStr.slice(0, 4));
  const mm = String(month).padStart(2, "0");
  const totalDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const startDate = `${year}-${mm}-01`;
  const endDate = `${year}-${mm}-${String(totalDays).padStart(2, "0")}`;

  // Holidays and weekly offs, resolved the same way the register page does:
  // every company holiday in the month, and the company's configured
  // working days (Sunday-only off when none are configured).
  const [company, holidayRows] = callerCompanyId
    ? await Promise.all([
        AttendanceRepo.findCompanyById(callerCompanyId),
        AttendanceRepo.findCompanyHolidaysInRange({ companyId: callerCompanyId, startDate, endDate }),
      ])
    : [null, []];
  const holidaysByDate: Record<string, string> = {};
  for (const h of holidayRows as any[]) {
    holidaysByDate[String(h.holidayDate).slice(0, 10)] = h.holidayName;
  }
  const workingDays = (company as any)?.companyWorkingDays;
  const isWeekOff = (weekday: number) =>
    Array.isArray(workingDays) && workingDays.length > 0 ? !workingDays.includes(WEEKDAY_NAMES[weekday]) : weekday === 0;

  const dayInfo = Array.from({ length: totalDays }, (_, i) => {
    const day = i + 1;
    const dateStr = `${year}-${mm}-${String(day).padStart(2, "0")}`;
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return { day, dateStr, weekday };
  });

  // Mirrors AttendanceRegister.jsx's fetchAttendance cell mapping.
  const cellCode = (u: any, d: { day: number; dateStr: string; weekday: number }): string => {
    const apiStatus = u.days?.[String(d.day)];
    const workedThisDay = apiStatus === "present" || apiStatus === "out";
    if (holidaysByDate[d.dateStr] && !workedThisDay) return "H";
    if (isWeekOff(d.weekday) && !workedThisDay) return "OFF";
    if (d.dateStr > todayStr) return "-";
    const apiDayType = u.dayTypes?.[String(d.day)];
    if (apiStatus === "leaveReject") return "R";
    if (apiDayType === "short_leave") return "S";
    if (apiDayType === "half_day") return "HD";
    if (workedThisDay) return "P";
    if (apiStatus === "leaveApproved") return "L";
    if (u.deactivatedFrom && d.dateStr >= u.deactivatedFrom) return "DA";
    return "A";
  };

  const sessions = exportUsers.length
    ? await AttendanceRepo.findTeamAttendanceForReport({
        employeeIds: exportUsers.map((u) => u.id),
        dateFilter: { [Op.between]: [startDate, endDate] },
      })
    : [];
  const sessionRows = sessions.map((row: any) => (row.get ? row.get({ plain: true }) : row));

  const hoursByUser = new Map<number, number>();
  const overtimeByUser = new Map<number, number>();
  // Distinct dates per user — a day with several punch sessions counts once.
  const lateDatesByUser = new Map<number, Set<string>>();
  // Approved-leave dates per user per leave type (Casual Leave, Unpaid Leave, …).
  const leaveDatesByUser = new Map<number, Map<string, Set<string>>>();
  const leaveTypeNames = new Set<string>();
  for (const s of sessionRows) {
    const uid = s.employee_id;
    const dateStr = String(s.date ?? "").slice(0, 10);
    hoursByUser.set(uid, (hoursByUser.get(uid) ?? 0) + (Number(s.working_hours) || 0));
    overtimeByUser.set(uid, (overtimeByUser.get(uid) ?? 0) + (Number(s.overtime) || 0));
    if (s.late && dateStr) {
      if (!lateDatesByUser.has(uid)) lateDatesByUser.set(uid, new Set());
      lateDatesByUser.get(uid)!.add(dateStr);
    }
    const leaveName = s.leaveType?.leaveName;
    if (s.status === "leaveApproved" && leaveName && dateStr) {
      leaveTypeNames.add(leaveName);
      if (!leaveDatesByUser.has(uid)) leaveDatesByUser.set(uid, new Map());
      const byType = leaveDatesByUser.get(uid)!;
      if (!byType.has(leaveName)) byType.set(leaveName, new Set());
      byType.get(leaveName)!.add(dateStr);
    }
  }
  // Only the leave types actually used this month get a column.
  const leaveTypeColumns = Array.from(leaveTypeNames).sort((a, b) => a.localeCompare(b));

  // ── Sheet 1: the register grid ──
  const shortDay = (weekday: number) => WEEKDAY_NAMES[weekday].slice(0, 3);
  const registerHeader = [
    "Employee Code",
    "Name",
    "Email",
    "Category",
    ...dayInfo.map((d) => `${d.day} ${shortDay(d.weekday)}`),
    "Present",
    "Half Day",
    "Short Day",
    "Absent",
    "Leave",
    ...leaveTypeColumns,
    "Leave Rejected",
    "Holiday",
    "Weekly Off",
    "Late Days",
    "Total Working Days",
    "Total Days",
    "Total Working Hours",
    "Overtime Hours",
  ];
  // Working days = the month's days minus weekly offs and company holidays
  // (the company calendar, same for every employee); Total Days = calendar
  // days in the month.
  const totalWorkingDays = dayInfo.filter((d) => !holidaysByDate[d.dateStr] && !isWeekOff(d.weekday)).length;
  const registerRows = exportUsers.map((u) => {
    const codes = dayInfo.map((d) => cellCode(u, d));
    // One column per register code, so nothing is folded into another
    // bucket: every day of the month lands in exactly one of
    // Present / Half Day / Short Day / Absent / Leave / Leave Rejected /
    // Holiday / Weekly Off (or is a future date).
    const count = (code: string) => codes.filter((c) => c === code).length;
    // Leave-type columns only count days the grid shows as "L", so they add
    // up to the Leave column (a leave on a holiday / week off / half day is
    // shown under that code instead).
    const leaveDays = new Set(dayInfo.filter((_, i) => codes[i] === "L").map((d) => d.dateStr));
    const leaveByType = leaveDatesByUser.get(u.id);
    const leaveTypeCount = (name: string) =>
      Array.from(leaveByType?.get(name) ?? []).filter((dateStr) => leaveDays.has(dateStr)).length;
    return [
      u.employeeCode ?? u.id,
      u.name,
      u.email ?? "",
      categoryOf(u),
      ...codes,
      count("P"),
      count("HD"),
      count("S"),
      count("A"),
      count("L"),
      ...leaveTypeColumns.map(leaveTypeCount),
      count("R"),
      count("H"),
      count("OFF"),
      lateDatesByUser.get(u.id)?.size ?? 0,
      totalWorkingDays,
      totalDays,
      Number((hoursByUser.get(u.id) ?? 0).toFixed(2)),
      Number((overtimeByUser.get(u.id) ?? 0).toFixed(2)),
    ];
  });
  const registerSheet = XLSX.utils.aoa_to_sheet([registerHeader, ...registerRows]);
  registerSheet["!cols"] = [
    { wch: 14 }, { wch: 24 }, { wch: 30 }, { wch: 10 },
    ...dayInfo.map(() => ({ wch: 6 })),
    ...registerHeader.slice(4 + dayInfo.length).map((h) => ({ wch: Math.max(8, h.length + 2) })),
  ];

  // ── Sheet 2: every punch session / attendance record in the month ──
  const sessionsSheetRows = sessionRows.map((s: any) => {
    const dateStr = String(s.date ?? "").slice(0, 10);
    const weekday = dateStr ? new Date(`${dateStr}T00:00:00.000Z`).getUTCDay() : null;
    return {
      "Employee Code": s.user?.employeeCode ?? "",
      "Employee Name": `${s.user?.firstName ?? ""} ${s.user?.lastName ?? ""}`.trim(),
      "Email": s.user?.email ?? "",
      "Role": s.user?.role ?? "",
      "Date": dateStr,
      "Day": weekday == null ? "" : WEEKDAY_NAMES[weekday],
      "Status": s.status ?? "",
      "Day Type": s.dayType ? DAY_TYPE_LABELS[s.dayType] ?? s.dayType : "",
      "Leave Type": s.leaveType?.leaveName ?? "",
      "Punch In": s.punch_in ? formatISTTime(new Date(s.punch_in)) : "",
      "Punch Out": s.punch_out ? formatISTTime(new Date(s.punch_out)) : "",
      "Working Hours": s.working_hours ?? "",
      "Overtime": s.overtime ?? "",
      "Late": s.late ? "Yes" : "No",
      "Source": s.attendanceSource ?? "",
      "Punch In Location": s.locationNameIn ?? "",
      "Punch Out Location": s.locationNameOut ?? "",
      "Travel Distance (km)": s.totalTravelDistanceKm ?? "",
      "Vehicle Allowance": s.vehicleAllowance ?? "",
    };
  });
  const sessionsSheet = XLSX.utils.json_to_sheet(
    sessionsSheetRows.length ? sessionsSheetRows : [{ "No attendance records found for this month": "" }]
  );

  // ── Sheet 3: legend for the register codes ──
  const legendSheet = XLSX.utils.aoa_to_sheet([
    ["Code", "Meaning"],
    ["P", "Present"],
    ["A", "Absent"],
    ["HD", "Half Day"],
    ["S", "Short Day"],
    ["L", "Leave"],
    ["R", "Leave Rejected"],
    ["H", "Holiday"],
    ["OFF", "Weekly Off"],
    ["DA", "Deactivated (from the day the account was deactivated; not counted as absent)"],
    ["-", "Future date"],
    [],
    ["Summary column", "Meaning"],
    ["Present … Weekly Off", "Number of days in the month with that code (each day counted in exactly one column)"],
    ["<Leave type> (e.g. Casual Leave)", "Leave (L) days of that type — only types used this month are shown"],
    ["Late Days", "Days with at least one late punch-in"],
    ["Total Working Days", "Days in the month minus weekly offs and company holidays"],
    ["Total Days", "Calendar days in the month"],
    ["Total Working Hours", "Sum of working hours of every punch session"],
    ["Overtime Hours", "Sum of overtime of every punch session"],
  ]);

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, registerSheet, "Attendance Register");
  XLSX.utils.book_append_sheet(workbook, sessionsSheet, "Punch Sessions");
  XLSX.utils.book_append_sheet(workbook, legendSheet, "Legend");

  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;

  return {
    buffer,
    filename: singleUser
      ? `Attendance_${String(singleUser.employeeCode ?? singleUser.id).replace(/[^A-Za-z0-9_-]/g, "")}_${year}-${mm}.xlsx`
      : `Attendance_Register_${year}-${mm}.xlsx`,
    rowCount: exportUsers.length,
  };
};

// ---- Bulk attendance upload ----

// Keys are space-separated (not snake_case) because normalizeStatusKey folds
// underscores to spaces too — so "half_day", "Half Day" and "half day" all
// normalize the same way regardless of which style the caller sends.
// Generic, non-leave-type-specific statuses (present/absent/week off/
// holiday) plus a legacy fallback for the old free-text leave words, kept
// for backward compatibility with templates downloaded before leave types
// became company-configurable — these never carry a companyLeaveId.
const BULK_ATTENDANCE_STATUS_MAP: Record<string, string> = {
  absent: "absent",
  present: "present",
  "double present": "present",
  "week off": "holiday",
  holiday: "holiday",
  "half day": "leaveApproved",
  "unpaid leave": "leaveApproved",
  "paid leave": "leaveApproved",
  "sick leave": "leaveApproved",
  "casual leave": "leaveApproved",
  "comp leave": "leaveApproved",
};

const normalizeStatusKey = (value: any): string =>
  String(value ?? "").trim().toLowerCase().replace(/[_\s]+/g, " ");

type BulkStatusResolution = { status: string; companyLeaveId: number | null };

// This company's configured leave types (by name or code) resolve to
// leaveApproved + the specific type's id — takes priority over the generic
// legacy map so "Comp Leave", "Maternity Leave", or any other custom type
// configured at registration is recognized by name in the bulk template.
const buildDynamicLeaveStatusMap = (leaveTypes: any[]): Record<string, BulkStatusResolution> => {
  const map: Record<string, BulkStatusResolution> = {};
  for (const lt of leaveTypes) {
    const entry: BulkStatusResolution = { status: "leaveApproved", companyLeaveId: lt.id };
    map[normalizeStatusKey(lt.leaveName)] = entry;
    map[normalizeStatusKey(lt.leaveCode)] = entry;
  }
  return map;
};

const resolveBulkStatus = (
  rawStatus: any,
  dynamicLeaveMap: Record<string, BulkStatusResolution>
): BulkStatusResolution | null => {
  const key = normalizeStatusKey(rawStatus);
  if (dynamicLeaveMap[key]) return dynamicLeaveMap[key];
  const legacyStatus = BULK_ATTENDANCE_STATUS_MAP[key];
  return legacyStatus ? { status: legacyStatus, companyLeaveId: null } : null;
};

// Uses local getters (not toISOString) — toISOString converts to UTC first,
// which shifts non-ISO date strings (e.g. CSV-reformatted "7/6/26") back a
// day in any timezone ahead of UTC.
const formatLocalDate = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};

const normalizeHeaderDate = (value: any): string | null => {
  if (value instanceof Date && !isNaN(value.getTime())) {
    return formatLocalDate(value);
  }
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value.trim())) {
    return value.trim().slice(0, 10);
  }
  const parsed = new Date(value);
  return isNaN(parsed.getTime()) ? null : formatLocalDate(parsed);
};

// A date-column cell may hold a status word (handled above) OR a punch-in
// clock time (e.g. "09:15", "9:15:00", "9:15 AM") to backfill a real
// punch_in for a past date. Excel time-formatted cells and plain text both
// come through sheet_to_json as strings in this format, so a status-word
// miss is retried against this pattern before falling back to "unknown".
const TIME_OF_DAY_RE = /^([0-1]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\s*(am|pm)?$/i;

const parseTimeOfDayOnDate = (dateStr: string, value: any): Date | null => {
  const raw = String(value ?? "").trim();
  const match = raw.match(TIME_OF_DAY_RE);
  if (!match) return null;

  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;
  const meridiem = match[4]?.toLowerCase();

  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    if (meridiem === "am") hours = hours === 12 ? 0 : hours;
    else hours = hours === 12 ? 12 : hours + 12;
  }

  // FIX: was `new Date(y, m-1, d, hours, minutes, seconds)` — the multi-arg
  // constructor interprets the time as the server's OS-local time, not
  // IST, same bug class as shiftStartInstant below. A bulk-uploaded
  // "09:15" punch-in is meant as 9:15 AM India time regardless of the
  // server's own timezone configuration.
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  const result = new Date(`${dateStr}T${hh}:${mm}:${ss}.000+05:30`);
  return isNaN(result.getTime()) ? null : result;
};

export const bulkMarkAttendance = async (
  loggedInId: number,
  companyId: number | undefined,
  file: SpacesFile | undefined,
  body: { fromDate?: string; toDate?: string; shiftId?: string }
) => {
  // Resolved once (not per-row) — bulk uploads don't carry per-employee
  // shift context, but they should still respect whether this company has
  // opted into overtime tracking at all, instead of always assuming yes.
  const bulkCompany = companyId ? await AttendanceRepo.findCompanyById(Number(companyId)) : null;
  const bulkOvertimeAllowed = (bulkCompany as any)?.overtimeAllowed ?? false;

  const bulkLeaveTypes = companyId ? await AttendanceRepo.findCompanyLeaveTypesForBulk(Number(companyId)) : [];
  const dynamicLeaveMap = buildDynamicLeaveStatusMap(bulkLeaveTypes);

  if (!file) throw new ServiceError("Attendance file (.csv or .xlsx) is required");

  const data = await getObjectFromSpaces(file.key, file.bucket);

  if (!data.Body) throw new ServiceError("Unable to read file from Spaces");

  const chunks: Buffer[] = [];
  for await (const chunk of data.Body as Readable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const buffer = Buffer.concat(chunks);

  // Parse .csv explicitly as text instead of relying on XLSX's binary-format
  // auto-detection — guards against edge cases (BOM from "CSV UTF-8" saves,
  // CRLF line endings, commas inside quoted names) silently mis-parsing.
  const isCsv =
    (file.originalname || "").toLowerCase().endsWith(".csv") || file.mimetype === "text/csv";
  const BOM = String.fromCharCode(0xfeff);
  const workbook = isCsv
    ? XLSX.read(buffer.toString("utf8").replace(new RegExp(`^${BOM}`), ""), {
        type: "string",
        cellDates: true,
        raw: false,
      })
    : XLSX.read(buffer, { type: "buffer", cellDates: true });
  const sheetName =
    workbook.SheetNames.find((name) => name.trim().toLowerCase() === "employee_details") ||
    workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];

  const rows: any[][] = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    raw: false,
    defval: "",
  });

  if (rows.length < 2) throw new ServiceError("No attendance rows found in the uploaded file");

  const [headerRow, ...dataRows] = rows;

  // Column 0: Staff Name, 1: Employee ID, 2: Job Title, 3+: dates
  const dateColumns: { index: number; date: string }[] = [];
  for (let i = 3; i < headerRow.length; i++) {
    const date = normalizeHeaderDate(headerRow[i]);
    if (date) dateColumns.push({ index: i, date });
  }
  const dateColumnIndexByDate = new Map<string, number>(
    dateColumns.map(({ index, date }) => [date, index])
  );

  // The frontend also sends fromDate/toDate alongside the file (the range
  // picked in the UI). When present, that range — not just the columns the
  // sheet happens to have — decides which dates get processed per
  // employee; any date in range with no column or a blank cell defaults to
  // "present" instead of being silently skipped.
  const { fromDate, toDate } = body;
  let rangeDates: string[] = dateColumns.map((c) => c.date);
  if (fromDate && toDate) {
    const normalizedFrom = normalizeHeaderDate(fromDate);
    const normalizedTo = normalizeHeaderDate(toDate);
    if (!normalizedFrom || !normalizedTo) throw new ServiceError("Invalid fromDate/toDate");
    if (normalizedFrom > normalizedTo) throw new ServiceError("fromDate must be before toDate");

    const start = new Date(normalizedFrom);
    const end = new Date(normalizedTo);
    const MAX_RANGE_DAYS = 366;
    const spanDays = Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1;
    if (spanDays > MAX_RANGE_DAYS) throw new ServiceError(`Date range too large (max ${MAX_RANGE_DAYS} days)`);

    // FIX: was formatLocalDate(cursor) + cursor.setDate(cursor.getDate()+1)
    // — normalizedFrom/normalizedTo are plain "YYYY-MM-DD" strings, which
    // the native Date parser anchors at UTC midnight, but formatLocalDate
    // reads the day back via *local* (OS) getters — a UTC-encode/
    // local-decode mismatch that only round-trips correctly on server OS
    // timezones at/ahead of UTC. Walking (and reading back) the cursor
    // with the UTC equivalents keeps encode and decode consistently
    // anchored to the same UTC-midnight instant throughout, regardless of
    // the server's OS timezone.
    rangeDates = [];
    const cursor = new Date(start);
    while (cursor <= end) {
      rangeDates.push(cursor.toISOString().slice(0, 10));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
  }

  // FIX: was getAllChildUserIds — the unscoped hierarchy meant a sheet row
  // naming an employee of the OTHER company (for an admin/manager assigned to
  // more than one) was accepted and written instead of being reported under
  // skippedNotInTeam. Scoped to the company this upload is being made in —
  // the same companyId already used above to resolve the leave types and
  // overtime policy; no resolvable company context behaves as before.
  const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, companyId ? Number(companyId) : null));
  const allowedIds = new Set<number>([loggedInId, ...childIds]);

  const skippedNonNumericEmployeeId: any[] = [];
  const skippedNotInTeam: number[] = [];
  const skippedUnknownStatus: { employeeId: number; date: string; status: any }[] = [];
  const skippedWrongShift: number[] = [];
  const skippedTooEarly: { employeeId: number; date: string; reason: string }[] = [];
  // FIX: the "present" branch below used to overwrite ANY existing status
  // unconditionally — including an active leave/leaveApproved day, which a
  // blank cell (defaulting to "present") or a routine re-upload could
  // silently clobber with no record of it happening. Same protection the
  // single "Mark Attendance" action already has, applied here too.
  const skippedActiveLeave: { employeeId: number; date: string; reason: string }[] = [];

  // "Employee ID" column holds each employee's human-facing code
  // (EMP00001, from the template's own "Employee ID" column) — resolved
  // against this caller's team up front, once, rather than per row. A bare
  // number is still accepted as a fallback (older templates downloaded
  // before employee codes existed, or someone typing the internal id
  // directly), so nothing already in the wild breaks.
  const teamForCodes = allowedIds.size ? await AttendanceRepo.findTeamEmployeeCodes([...allowedIds]) : [];
  const idByEmployeeCode = new Map<string, number>(
    teamForCodes
      .filter((u: any) => u.employeeCode)
      .map((u: any) => [String(u.employeeCode).toUpperCase(), u.id])
  );
  // The company's own Employee ID (e.g. DVT160 — Additional Details, and what
  // the web shows / puts in the downloaded template) is accepted too. Only
  // this caller's team; an ID shared by two people is ambiguous and ignored.
  const idByCompanyEmployeeId = new Map<string, number>();
  if (allowedIds.size) {
    const extIds = (await EmployeeExtraDetails.findAll({
      where: { userId: { [Op.in]: [...allowedIds] }, employeeIdExternal: { [Op.ne]: null } },
      attributes: ["userId", "employeeIdExternal"],
    })) as any[];
    const ambiguous = new Set<string>();
    for (const r of extIds) {
      const key = String(r.employeeIdExternal || "").trim().toUpperCase();
      if (!key) continue;
      if (idByCompanyEmployeeId.has(key) && idByCompanyEmployeeId.get(key) !== Number(r.userId)) ambiguous.add(key);
      else idByCompanyEmployeeId.set(key, Number(r.userId));
    }
    ambiguous.forEach((k) => idByCompanyEmployeeId.delete(k));
  }
  const resolveEmployeeIdCell = (rawCell: any): number | null => {
    const trimmed = String(rawCell ?? "").trim();
    if (!trimmed) return null;
    const byCode = idByEmployeeCode.get(trimmed.toUpperCase());
    if (byCode !== undefined) return byCode;
    const byCompanyId = idByCompanyEmployeeId.get(trimmed.toUpperCase());
    if (byCompanyId !== undefined) return byCompanyId;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) && Number.isInteger(numeric) && numeric >= 0 ? numeric : null;
  };

  // Pass 1: collect every row's employeeId that resolves to someone on this
  // caller's team, so their shifts can be resolved in one batch query each
  // (2 queries total) instead of one query per row.
  const validEmployeeIds: number[] = [];
  for (const row of dataRows) {
    const resolved = resolveEmployeeIdCell(row[1]);
    if (resolved !== null && allowedIds.has(resolved)) {
      validEmployeeIds.push(resolved);
    }
  }

  const requestedShiftId = body.shiftId ? Number(body.shiftId) : null;

  const employeeShiftInfo = validEmployeeIds.length ? await AttendanceRepo.findUsersShiftInfo(validEmployeeIds) : [];
  const shiftInfoByEmployee = new Map<number, { shiftId: number | null; firstName: string | null }>(
    employeeShiftInfo.map((u: any) => [u.id, { shiftId: u.shiftId ?? null, firstName: u.firstName ?? null }])
  );
  const involvedShiftIds = [...new Set(employeeShiftInfo.map((u: any) => u.shiftId).filter((id: any): id is number => !!id))];
  const shiftsById = involvedShiftIds.length
    ? new Map((await AttendanceRepo.findShiftsByIds(involvedShiftIds)).map((s: any) => [s.id, s]))
    : new Map<number, any>();

  // FIX: was new Date().toISOString().slice(0, 10) — toISOString() converts
  // to UTC first, rolling the calendar day backward for any real-world IST
  // time before ~05:30, so a bulk "present" row for a genuinely-today date
  // could be wrongly gated (or wrongly let through) by the shift-start
  // window check below. getISTDateString() is deployment-proof.
  const todayDateOnly = getISTDateString();

  type Assignment = { employee_id: number; date: string; status: string; punch_in?: Date; companyLeaveId?: number | null };
  const assignments: Assignment[] = [];
  const employeeIds = new Set<number>();

  for (const row of dataRows) {
    const rawEmployeeId = row[1];
    const resolvedEmployeeId = resolveEmployeeIdCell(rawEmployeeId);

    if (resolvedEmployeeId === null) {
      if (String(rawEmployeeId ?? "").trim()) skippedNonNumericEmployeeId.push(rawEmployeeId);
      continue;
    }

    const employeeId = resolvedEmployeeId;
    if (!allowedIds.has(employeeId)) {
      skippedNotInTeam.push(employeeId);
      continue;
    }

    const empShiftInfo = shiftInfoByEmployee.get(employeeId);

    // If this upload was scoped to a specific shift (dropdown), reject any
    // employee not actually assigned to that shift outright — guards
    // against a manually-edited sheet slipping someone in under the wrong
    // roster.
    if (requestedShiftId && empShiftInfo?.shiftId !== requestedShiftId) {
      skippedWrongShift.push(employeeId);
      continue;
    }

    const empShift = empShiftInfo?.shiftId ? shiftsById.get(empShiftInfo.shiftId) : null;

    // Only "present" rows for TODAY are gated — marking someone present for
    // a past date is a correction (no "about to start" to wait for), and
    // leave/holiday rows don't involve showing up at all. No assigned shift
    // never gates (nothing to wait for).
    const applyIfNotTooEarly = (date: string, status: string, extra: Partial<Assignment> = {}) => {
      if (status === "present" && date === todayDateOnly && empShift && isBeforeShiftWindow(empShift, date)) {
        skippedTooEarly.push({
          employeeId,
          date,
          reason: formatShiftWindowMessage(empShift, date, empShiftInfo?.firstName ?? undefined),
        });
        return;
      }
      employeeIds.add(employeeId);
      assignments.push({ employee_id: employeeId, date, status, ...extra });
    };

    for (const date of rangeDates) {
      const colIndex = dateColumnIndexByDate.get(date);
      const rawStatus = colIndex !== undefined ? row[colIndex] : undefined;

      // No column for this date, or the cell is blank: default to present
      // rather than silently skipping the day.
      if (!String(rawStatus ?? "").trim()) {
        applyIfNotTooEarly(date, "present");
        continue;
      }

      const resolved = resolveBulkStatus(rawStatus, dynamicLeaveMap);
      if (resolved) {
        applyIfNotTooEarly(date, resolved.status, { companyLeaveId: resolved.companyLeaveId });
        continue;
      }

      // Not a recognized status word — try it as a punch-in clock time
      // (e.g. "09:15") to backfill a real punch_in for that date.
      const punchInTime = parseTimeOfDayOnDate(date, rawStatus);
      if (punchInTime) {
        applyIfNotTooEarly(date, "present", { punch_in: punchInTime });
        continue;
      }

      skippedUnknownStatus.push({ employeeId, date, status: rawStatus });
    }
  }

  if (assignments.length === 0) {
    return {
      applied: 0,
      skippedNonNumericEmployeeId,
      skippedNotInTeam,
      skippedUnknownStatus,
      skippedWrongShift,
      skippedTooEarly,
      skippedActiveLeave,
    };
  }

  const dates = [...new Set(assignments.map((a) => a.date))];

  const existingRows = await AttendanceRepo.findAttendanceRowsForBulk([...employeeIds], dates);

  const existingMap = new Map<string, any>();
  for (const row of existingRows) {
    existingMap.set(`${row.employee_id}|${row.date}`, row);
  }

  const toCreate: Assignment[] = [];
  const toUpdate: any[] = [];

  // Same employee -> shift resolution built for the start-time gate above,
  // reused here so a bulk-backfilled punch's half-day/overtime classification
  // respects that employee's own shift thresholds — matching what
  // self-service punch-out already does — instead of silently falling back
  // to the hardcoded 8h/4h split for everyone.
  const resolveEmployeeShift = (employeeId: number) => {
    const info = shiftInfoByEmployee.get(employeeId);
    return info?.shiftId ? shiftsById.get(info.shiftId) ?? null : null;
  };

  for (const assignment of assignments) {
    const key = `${assignment.employee_id}|${assignment.date}`;
    const existing = existingMap.get(key);
    const empShiftForRow = resolveEmployeeShift(assignment.employee_id);

    if (assignment.status === "present") {
      if (existing && LEAVE_STATUSES.includes(existing.status)) {
        skippedActiveLeave.push({
          employeeId: assignment.employee_id,
          date: assignment.date,
          reason: `Marked "${existing.status}" — reject/cancel the leave first before marking present.`,
        });
        continue;
      }
      // Punch-in/out are derived from the employee's assigned shift, same
      // as the single "Mark Present" action — a typed punch-in time (e.g.
      // "09:15") overrides the shift's own start, but punch_out (and the
      // working_hours/dayType/overtime built from it) still comes from the
      // shift's end time, so a bulk-marked day reflects the hours actually
      // scheduled instead of staying null forever.
      const derived = deriveShiftPunchFields(empShiftForRow, bulkCompany, assignment.date, assignment.punch_in ?? null);

      if (existing) {
        existing.status = "present";
        // A real punch means they showed up — no longer a leave day, so any
        // prior leave-type association is stale and must be cleared.
        existing.companyLeaveId = null;
        existing.punch_in = derived.punchIn;
        // Prefer an existing real punch_out if there is one and it's later
        // than the (possibly new) punch_in — don't discard a genuine punch
        // just because this row is being backfilled/re-marked.
        const keepExistingPunchOut = existing.punch_out && existing.punch_out > derived.punchIn;
        existing.punch_out = keepExistingPunchOut ? existing.punch_out : derived.punchOut;
        if (existing.punch_out) {
          const workingHours = Number(
            ((existing.punch_out.getTime() - derived.punchIn.getTime()) / (1000 * 60 * 60)).toFixed(2)
          );
          const officeHours = empShiftForRow?.workingHours && empShiftForRow.workingHours > 0 ? empShiftForRow.workingHours : 8;
          existing.working_hours = workingHours;
          existing.dayType = getDayTypeFromWorkingHours(workingHours, empShiftForRow, bulkCompany);
          existing.overtime = bulkOvertimeAllowed && workingHours > officeHours ? Number((workingHours - officeHours).toFixed(2)) : 0;
        } else {
          existing.working_hours = null;
          existing.dayType = null;
          existing.overtime = null;
        }
        toUpdate.push(existing);
      } else {
        toCreate.push({
          ...assignment,
          punch_in: derived.punchIn,
          punch_out: derived.punchOut,
          working_hours: derived.workingHours,
          dayType: derived.dayType,
          overtime: derived.overtime,
        } as any);
      }
    } else if (existing) {
      if (LEAVE_STATUSES.includes(existing.status) && assignment.status !== "leave") {
        skippedActiveLeave.push({
          employeeId: assignment.employee_id,
          date: assignment.date,
          reason: `Marked "${existing.status}" — reject/cancel the leave first before marking ${String(assignment.status).replace("_", " ")}.`,
        });
        continue;
      }
      // Bulk-marking overwrites the day's status directly; punch-derived
      // fields from any prior real punch no longer apply and must be
      // cleared, or they end up contradicting the new status (e.g.
      // status "absent" next to a full punched day's hours).
      existing.status = assignment.status;
      existing.companyLeaveId = assignment.companyLeaveId ?? null;
      existing.punch_in = null;
      existing.punch_out = null;
      existing.working_hours = null;
      existing.dayType = null;
      existing.overtime = null;
      toUpdate.push(existing);
    } else {
      toCreate.push(assignment);
    }
  }

  // All rows for this upload commit or roll back together (transaction).
  const created: any[] = (await AttendanceRepo.saveBulkAttendance(toUpdate, toCreate)) || [];

  // FIX: bulk-marked present/half days never got a travel calculation.
  // Worked out in the background, one day at a time, so a month-long sheet
  // doesn't hold up the upload. Same rules as Mark Present above.
  const travelIds = [...toUpdate, ...created].filter(isClosedDay).map((r) => Number(r.id)).filter(Boolean);
  if (travelIds.length > 0) {
    void (async () => {
      for (const id of travelIds) await finalizeTravelForAttendanceRow(id, companyId ?? null);
    })().catch((err) => console.error("bulkMarkAttendance travel follow-up failed (non-blocking):", err));
  }

  return {
    // FIX: was assignments.length — that counted every row that reached this
    // stage, but a row can now be skipped here too (skippedActiveLeave)
    // without ending up in toCreate/toUpdate, so it stopped meaning "actually
    // applied" the moment that skip path was added.
    applied: toCreate.length + toUpdate.length,
    created: toCreate.length,
    updated: toUpdate.length,
    skippedNonNumericEmployeeId,
    skippedNotInTeam,
    skippedUnknownStatus,
    skippedWrongShift,
    skippedTooEarly,
    skippedActiveLeave,
    travelQueued: travelIds.length,
  };
};

// A day that is punched in and out, with the punch-out already in the past.
const isClosedDay = (row: any): boolean =>
  !!row?.punch_in && !!row?.punch_out && new Date(row.punch_out).getTime() <= Date.now();

// ---- Self-service (punch in/out, today, list) ----

// ── Shift-start gate ─────────────────────────────────────────────────────
// An employee's attendance for "today" can only be marked present starting
// this many minutes before their assigned shift's start time ("about to
// start") — shared by markAttendancePresent, bulkMarkAttendance, and
// self-service punch-in so "shift about to start" means the same instant
// everywhere in the app, not three slightly different rules.
const EARLY_MARK_LEAD_MINUTES = 30;

// dateStr: "YYYY-MM-DD". Builds the actual Date instant the shift starts on
// that day from its "HH:mm[:ss]" startTime string.
// FIX: was `new Date(y, m-1, d, h, min, 0)` — the multi-arg constructor
// interprets h/min as the server's OS-local time, not IST, so a shift
// configured as "09:30" (meant as 9:30 AM India time) silently meant a
// different real-world moment on any server whose OS timezone isn't IST
// (e.g. 09:30 UTC = 3:00 PM IST on a UTC-configured host) — this is what
// was blocking real punch-ins with a shift-window error at the wrong time.
// parseISTTime parses an explicit "+05:30" offset, which is not
// OS-timezone-dependent.
const shiftStartInstant = (shift: { startTime?: string } | null | undefined, dateStr: string): Date | null => {
  if (!shift?.startTime) return null;
  return parseISTTime(dateStr, shift.startTime);
};

// Builds the shift's end instant on `dateStr`, rolling to the next calendar
// day when endTime <= startTime (a night shift crossing midnight, e.g.
// 22:00–06:00) — otherwise a same-day "end before start" would produce a
// negative/zero working-hours span.
const shiftEndInstant = (
  shift: { startTime?: string; endTime?: string } | null | undefined,
  dateStr: string
): Date | null => {
  if (!shift?.endTime) return null;
  const start = shiftStartInstant(shift, dateStr);
  const end = parseISTTime(dateStr, shift.endTime);
  // FIX: was end.setDate(end.getDate() + 1) — OS-local getDate/setDate.
  // India has no DST so this happened to still land on the correct instant
  // on any fixed-offset server OS timezone, but pure ms arithmetic (+24h)
  // is unconditionally correct and removes any dependency on the server's
  // OS timezone (or its DST rules) at all.
  if (start && end <= start) return new Date(end.getTime() + 24 * 60 * 60 * 1000);
  return end;
};

// Derives punch_in/punch_out/working_hours/dayType/overtime for a day being
// marked present administratively (single mark or a bulk "present" row)
// from the employee's assigned shift — so a retroactively-marked day
// reflects the hours they were actually scheduled to work, not an arbitrary
// time an admin happened to pick. `explicitPunchIn` (bulk's punch-time-
// backfill cells, e.g. "09:15") overrides the shift's own start time while
// punch_out still comes from the shift's end. Returns punch_in only (no
// punch_out/derived fields) when there's no assigned shift, matching the
// previous fallback behavior for shift-less employees.
const deriveShiftPunchFields = (
  shift: { startTime?: string; endTime?: string; fullDayHours?: number | null; halfDayAfter?: number | null; workingHours?: number | null } | null | undefined,
  company: { autoHalfDayAfter?: number | null; overtimeAllowed?: boolean | null } | null | undefined,
  dateStr: string,
  explicitPunchIn?: Date | null
): {
  punchIn: Date;
  punchOut: Date | null;
  workingHours: number | null;
  dayType: "full_day" | "half_day" | "short_leave" | null;
  overtime: number | null;
} => {
  const punchIn = explicitPunchIn ?? shiftStartInstant(shift, dateStr);
  const punchOut = shiftEndInstant(shift, dateStr);

  if (!punchIn || !punchOut || punchOut <= punchIn) {
    return { punchIn: punchIn ?? new Date(), punchOut: null, workingHours: null, dayType: null, overtime: null };
  }

  const workingHours = Number(((punchOut.getTime() - punchIn.getTime()) / (1000 * 60 * 60)).toFixed(2));
  const officeHours = shift?.workingHours && shift.workingHours > 0 ? shift.workingHours : 8;
  const overtime = company?.overtimeAllowed && workingHours > officeHours ? Number((workingHours - officeHours).toFixed(2)) : 0;
  const dayType = getDayTypeFromWorkingHours(workingHours, shift, company);

  return { punchIn, punchOut, workingHours, dayType, overtime };
};

// How much of [punchIn, punchOut] actually falls within the employee's
// assigned shift window on `dateStr` — punching in well before the shift
// starts, or staying logged in well past it, no longer pads out "hours
// worked" for a window that was never actually the shift. Used only for the
// half-day/absent status decision and dayType classification below; the
// STORED working_hours (session length, overtime baseline) stays the raw
// punch duration exactly as before — this is a separate, internal number.
// Falls back to the raw duration when there's no assigned shift to compare
// against (nothing to be "aware" of, same as isBeforeShiftWindow's own
// no-op-without-a-shift behaviour).
export const computeShiftOverlapHours = (
  shift: { startTime?: string; endTime?: string } | null | undefined,
  dateStr: string,
  punchIn: Date,
  punchOut: Date,
  rawWorkingHours: number
): number => {
  const shiftStart = shiftStartInstant(shift, dateStr);
  const shiftEnd = shiftEndInstant(shift, dateStr);
  if (!shiftStart || !shiftEnd) return rawWorkingHours;

  const effectiveStart = punchIn > shiftStart ? punchIn : shiftStart;
  const effectiveEnd = punchOut < shiftEnd ? punchOut : shiftEnd;
  const overlapMs = effectiveEnd.getTime() - effectiveStart.getTime();
  return overlapMs > 0 ? Number((overlapMs / (1000 * 60 * 60)).toFixed(2)) : 0;
};

// True when `atInstant` is still more than EARLY_MARK_LEAD_MINUTES before
// the shift's start on `dateStr` — i.e. too early to mark present yet.
// No assigned shift (shift is null) never gates — there's nothing to wait
// for, matching how punch-in already behaves when no shift is assigned.
const isBeforeShiftWindow = (
  shift: { startTime?: string } | null | undefined,
  dateStr: string,
  atInstant: Date = new Date()
): boolean => {
  const start = shiftStartInstant(shift, dateStr);
  if (!start) return false;
  const earliestAllowed = new Date(start.getTime() - EARLY_MARK_LEAD_MINUTES * 60000);
  return atInstant < earliestAllowed;
};

const formatShiftWindowMessage = (
  shift: { startTime?: string; shiftName?: string },
  dateStr: string,
  employeeName?: string
): string => {
  const start = shiftStartInstant(shift, dateStr)!;
  const earliestAllowed = new Date(start.getTime() - EARLY_MARK_LEAD_MINUTES * 60000);
  // FIX: was d.getHours()/getMinutes() (OS-local getters) — would display
  // the wrong wall-clock time on a server whose OS timezone isn't IST, even
  // after the instant itself was computed correctly. formatISTTime shifts
  // into IST before reading the hour/minute, regardless of server OS tz.
  const fmt = formatISTTime;
  const who = employeeName ? `${employeeName}'s` : "This employee's";
  const shiftLabel = shift.shiftName ? `${shift.shiftName} shift` : "shift";
  return `${who} ${shiftLabel} starts at ${fmt(start)} — attendance can only be marked from ${fmt(earliestAllowed)} onward.`;
};

// Resolve an employee's assigned shift + their company's attendance
// policy + their branch (for geofencing) — precedence used throughout this
// file: employee's Shift > Company policy > hardcoded fallback, only when
// neither is configured.
//
// FIX: companyId used to be derived ONLY from the shift/branch's own
// companyId — fine for a employee (always has both), but admin/manager
// accounts routinely have neither (shiftId/branchId are null), so company
// silently resolved to null for them: late-marking fell back to a
// hardcoded 09:30/no-grace regardless of the company's actual
// lateMarkAfter policy, and overtime could never be credited since
// company.overtimeAllowed was never even looked up. `callerCompanyId` is
// the same companyId tokenCheck already resolves for every role (via
// Company.adminId/CompanyAdmin for admin, CompanyManager for manager) —
// passing it through here means an admin/manager without a shift still
// gets their real company's policy instead of a hardcoded stand-in.
const resolveAttendanceContext = async (employeeId: number, callerCompanyId?: number | null) => {
  const employee = (await AttendanceRepo.findEmployeeById(employeeId)) as any;

  const [shift, branch] = await Promise.all([
    employee?.shiftId ? AttendanceRepo.findShiftById(employee.shiftId) : Promise.resolve(null),
    employee?.branchId ? AttendanceRepo.findBranchById(employee.branchId) : Promise.resolve(null),
  ]);

  const companyId = (shift as any)?.companyId ?? (branch as any)?.companyId ?? callerCompanyId ?? null;
  const company = companyId ? await AttendanceRepo.findCompanyById(companyId) : null;

  return { shift: shift as any, company: company as any, branch: branch as any };
};

export const attendancePunchIn = async (finalUserId: number, callerCompanyId: number | null, body: any, file?: any) => {
  const { punch_in, latitude_in, longitude_in } = body || {};

  if (!punch_in) throw new ServiceError("Punch-in time is required");

  // Backend must not trust frontend-side lat/lng validation alone — reject
  // garbage coordinates outright rather than silently storing them (location
  // itself stays optional here; geofencing below is what actually requires
  // it for companies that need it).
  if ((latitude_in !== undefined && latitude_in !== null) || (longitude_in !== undefined && longitude_in !== null)) {
    if (!isValidCoordinate(latitude_in, longitude_in)) {
      throw new ServiceError("Invalid location coordinates");
    }
  }

  // FIX: was formatLocalDate(new Date()) — formatLocalDate reads local
  // getFullYear()/getMonth()/getDate(), which only resolve to the IST
  // calendar day because this dev machine's OS timezone happens to be set
  // to Asia/Kolkata; on the DigitalOcean production host (OS timezone not
  // guaranteed to be IST) this would silently record an early-morning punch
  // against the wrong day. getISTDateString() computes the IST calendar
  // date via explicit +5:30 offset arithmetic instead, so it's correct
  // regardless of the server's OS timezone.
  const today = getISTDateString();

  const activeSession = await AttendanceRepo.findActivePunchSession(finalUserId, today);
  if (activeSession) throw new ServiceError("You have already punched-in. Please punch-out first.");

  // Attendance Security (modules/attendanceSecurity) — device binding and
  // photo-required checks, each a no-op unless an admin explicitly enabled
  // it for this user. Device check runs before anything else in this
  // function's flow that would mutate state, so a blocked device never
  // partially applies a punch-in.
  const securityFlags = await AttendanceSecurity.getUserSecurityFlags(finalUserId);
  if (securityFlags.isDeviceSecurityRequired) {
    await AttendanceSecurity.checkDeviceSecurity(finalUserId, callerCompanyId, body?.deviceId, body?.deviceName, body?.deviceType);
  }

  const { shift, company, branch } = await resolveAttendanceContext(Number(finalUserId), callerCompanyId);

  // Attendance policy (null = none saved → previous behaviour everywhere).
  const punchInPolicy = await resolvePolicy(company?.id ?? null, shift?.id ?? null, today);
  const punchInFlexibleTiming = !!punchInPolicy && isFlexibleTiming(punchInPolicy.mode, punchInPolicy.config);

  // Shift-start gate — can't punch in for today until the assigned shift is
  // about to start (within EARLY_MARK_LEAD_MINUTES of its start time). No
  // assigned shift skips this entirely. A policy with a punch-in window
  // replaces this fixed 30-minute rule with its own window (server clock).
  // A flexible-timing policy has no fixed start, so neither gate applies.
  if (punchInFlexibleTiming) {
    // any time of day
  } else if (punchInPolicy?.config.punchIn.restrictToWindow) {
    const window = shiftWindowOn(shift, today);
    if (window?.start) {
      const now = Date.now();
      const earliest = window.start.getTime() - punchInPolicy.config.punchIn.earlyMinutes * 60000;
      const latest = window.start.getTime() + punchInPolicy.config.punchIn.lateMinutes * 60000;
      if (now < earliest || now > latest) {
        throw new ServiceError(
          "Punch-in is outside your permitted attendance window. Please contact your manager or submit a regularization request.",
          400,
          { code: "PUNCH_IN_OUTSIDE_WINDOW", windowStart: new Date(earliest).toISOString(), windowEnd: new Date(latest).toISOString() }
        );
      }
    }
  } else if (isBeforeShiftWindow(shift, today)) {
    throw new ServiceError(formatShiftWindowMessage(shift, today));
  }

  // Per-user geo-fencing (super_admin/admin-configured, see modules/geoFencing)
  // takes precedence over the company-wide branch geofence below when it's
  // enabled for this specific employee — it's the more specific rule.
  // Throws ServiceError itself (with the exact user-facing copy) when the
  // employee is outside their configured radius or location is missing.
  const userGeoFence = await checkUserGeoFencing(finalUserId, latitude_in, longitude_in);

  // Company-wide branch geofencing — only enforced when the company
  // requires it, the employee's branch has geofence data configured, AND
  // no per-user geofence already governed this punch above; missing config
  // never blocks a punch (there's nothing to enforce against).
  const geofencingActive =
    !userGeoFence.enforced &&
    !(userGeoFence as any).bypassed &&
    (company?.geoFencingRequired ?? true) &&
    (company?.officeLocationRequired ?? true) &&
    branch?.latitude != null &&
    branch?.longitude != null &&
    Number(branch?.geoRadius) > 0;

  if (geofencingActive) {
    if (latitude_in == null || longitude_in == null) {
      throw new ServiceError("Location is required to punch in for this company");
    }
    const distance = haversineMeters(
      Number(latitude_in),
      Number(longitude_in),
      Number(branch.latitude),
      Number(branch.longitude)
    );
    // FIX: compared against branch.git (not a real field — always undefined,
    // so Number(undefined) is NaN and `distance > NaN` is always false),
    // which meant this check could never actually reject a punch-in
    // regardless of how far away it came from. Compare against the branch's
    // actual configured radius.
    if (distance > Number(branch.geoRadius)) {
      throw new ServiceError(
        `You are ${Math.round(distance)}m away from ${branch.branchName || "your branch"} — must be within ${branch.geoRadius}m to punch in`
      );
    }
  }

  // Check if this is the first punch of the day to determine "late" status
  // — shift start time + company grace minutes, falling back to 09:30 with
  // no grace only when neither is configured.
  const todaysRows: any[] = await AttendanceRepo.findAttendanceRowsForDate(finalUserId, today);

  // FIX: an approved full-day leave row used to be silently overwritten by a
  // punch-in (status, companyLeaveId wiped) while the leave stayed deducted.
  // Same rule Mark Attendance already applies: cancel the leave first.
  const fullDayLeaveRow = todaysRows.find((r) => r.status === "leaveApproved" && !r.dayType);
  if (fullDayLeaveRow) {
    throw new ServiceError(
      "You are on approved leave today. Ask your manager to cancel the leave before punching in.",
      400,
      { code: "ON_APPROVED_LEAVE" }
    );
  }

  // FIX: a second punch-in on the same day used to REUSE the day's row —
  // overwriting the first session's punch-in and hours (a lunch-break
  // punch-out/in left only the afternoon counted → HD/S) and wiping an
  // approved half-day/short-leave row. Now only a row with no punch at all
  // and no approved leave (an admin "absent" mark, a pending/rejected leave
  // placeholder) is reused; every other punch-in starts a new session row,
  // and the day is classified from all of its sessions at punch-out.
  const existingRecordsForToday =
    [...todaysRows].reverse().find((r) => !r.punch_in && r.status !== "leaveApproved") ?? null;
  const isFirstSessionToday = !todaysRows.some((r) => r.punch_in);

  let late = false;
  if (isFirstSessionToday && !punchInFlexibleTiming) {
    const officeStartTime = shift?.startTime || "09:30:00";
    const graceMinutes = punchInPolicy ? punchInPolicy.config.lateGraceMinutes : company?.lateMarkAfter ?? 0;
    // FIX: was new Date(y, m-1, d, startHour, startMin+grace, 0) — the
    // multi-arg constructor interprets these numbers as the server's
    // OS-local time, not IST — the exact same bug class that broke
    // shift-window punch-in gating in production. A shift/company-
    // configured start time (e.g. "09:30") is always meant as India
    // wall-clock time, regardless of the server's own OS timezone.
    // parseISTTime resolves the base instant via an explicit "+05:30"
    // offset; grace minutes are then pure ms arithmetic on that
    // already-correct instant.
    // Same rule as a corrected (regularized) day — see lateArrival.rules.
    late = isLateArrival(today, punch_in, String(officeStartTime), graceMinutes);
  }

  const punchInTime = new Date(punch_in);

  // A row for today already exists but isn't an active "present" session
  // (already punched out once today, or an admin-marked absent/leave/holiday
  // day) — reuse that same row instead of creating a second one for the
  // same employee+date, which the rest of the app (Mark Attendance,
  // Attendance Register, bulk upload) all assume is unique. A genuine punch
  // is the most authoritative record of what actually happened that day, so
  // it overrides whatever the row previously said. "late" reflects the
  // day's first arrival only — preserved as-is on a re-punch, not recomputed.
  // Resolved once here (branch-match first, then reverse geocode) and
  // persisted on the row — the travel timeline then just reads it back
  // instead of re-geocoding on every GET /travel/:date.
  const locationNameIn = isValidCoordinate(latitude_in, longitude_in)
    ? await resolveAttendanceLocationName(latitude_in, longitude_in, company?.id ?? null)
    : null;

  // Photo requirement — checked last (after everything else that could
  // reject this punch) so a photo is only ever demanded once every other
  // check has already passed. Never silently marks attendance successful
  // without a required photo actually stored.
  let attendancePhotoUrl: string | null = file?.location ?? null;
  if (securityFlags.isAttendancePhotoRequired && !attendancePhotoUrl) {
    throw new ServiceError(
      "A photo is required to punch in. Please capture a photo and try again.",
      400,
      { code: "PHOTO_REQUIRED", action: "RETRY_PHOTO" }
    );
  }
  if (attendancePhotoUrl) {
    AttendanceSecurity.logSecurityEvent({
      userId: finalUserId,
      companyId: callerCompanyId,
      actorId: finalUserId,
      eventType: "PHOTO_UPLOADED",
    });
  }

  if (existingRecordsForToday) {
    existingRecordsForToday.punch_in = punchInTime;
    existingRecordsForToday.punch_out = null as any;
    existingRecordsForToday.working_hours = null as any;
    existingRecordsForToday.dayType = null as any;
    existingRecordsForToday.overtime = null as any;
    existingRecordsForToday.status = "present" as any;
    existingRecordsForToday.companyLeaveId = null as any;
    // Only punch-less rows are reused now, so this is the day's first
    // arrival — record its late flag and clear the previous outcome.
    existingRecordsForToday.late = late;
    existingRecordsForToday.statusReason = null;
    existingRecordsForToday.autoPunchedOut = false;
    existingRecordsForToday.earlyDeparture = false;
    existingRecordsForToday.attendancePolicyId = null;
    existingRecordsForToday.latitude_in = latitude_in;
    existingRecordsForToday.longitude_in = longitude_in;
    existingRecordsForToday.locationNameIn = locationNameIn;
    existingRecordsForToday.locationNameOut = null as any;
    existingRecordsForToday.geoFencingEnabled = userGeoFence.enforced;
    existingRecordsForToday.geoFencingVerified = userGeoFence.enforced ? !!userGeoFence.verified : null as any;
    existingRecordsForToday.geoFenceDistance = userGeoFence.enforced ? userGeoFence.distanceMeters ?? null : null as any;
    existingRecordsForToday.attendancePhoto = attendancePhotoUrl;
    existingRecordsForToday.punchInDeviceId = body?.deviceId ?? null;
    // A fresh punch-in starts a new day-session — any travel totals computed
    // against the previous session's punch-out are no longer valid.
    existingRecordsForToday.lastMeetingId = null as any;
    existingRecordsForToday.finalLegDistanceKm = null as any;
    existingRecordsForToday.totalTravelDistanceKm = null as any;
    existingRecordsForToday.vehicleAllowanceRateApplied = null as any;
    existingRecordsForToday.vehicleAllowance = null as any;
    existingRecordsForToday.distanceCalculationStatus = null as any;
    await existingRecordsForToday.save();
    AttendanceSecurity.logSecurityEvent({
      userId: finalUserId,
      companyId: callerCompanyId,
      actorId: finalUserId,
      eventType: "ATTENDANCE_MARKED",
      attendanceId: existingRecordsForToday.id,
      message: "Punch-in",
    });
    return existingRecordsForToday;
  }

  const created = await AttendanceRepo.createAttendanceRecord({
    employee_id: finalUserId,
    date: today,
    punch_in: punchInTime,
    status: "present",
    late,
    latitude_in,
    longitude_in,
    locationNameIn,
    geoFencingEnabled: userGeoFence.enforced,
    geoFencingVerified: userGeoFence.enforced ? !!userGeoFence.verified : null,
    geoFenceDistance: userGeoFence.enforced ? userGeoFence.distanceMeters ?? null : null,
    attendancePhoto: attendancePhotoUrl,
    punchInDeviceId: body?.deviceId ?? null,
  } as any);

  AttendanceSecurity.logSecurityEvent({
    userId: finalUserId,
    companyId: callerCompanyId,
    actorId: finalUserId,
    eventType: "ATTENDANCE_MARKED",
    attendanceId: (created as any).id,
    message: "Punch-in",
  });

  return created;
};

// Derived from a punch-out session's working_hours against the employee's
// shift thresholds (fullDayHours / halfDayAfter, both in HOURS — compared
// directly against workingHours) when a shift is assigned, falling back to
// the company's autoHalfDayAfter policy (registration Step3 — collected in
// MINUTES, per that form's own label, so it's converted to hours here)
// when the shift itself doesn't specify one, and only then to an 8h full
// day / 4h half day hardcoded split — same "Shift > Company > hardcoded"
// precedence used throughout this file (geofencing, lateMarkAfter, etc.).
// Previously this used a hardcoded <3h / <9h split regardless of shift —
// which, e.g., misclassified a full 8h day as "half_day" since 8 < 9.
// Extracted so both getDayTypeFromWorkingHours' classification and
// attendancePunchOut/the auto-punch-out cron's "did they even reach half a
// day" status rule below use the exact same threshold, instead of each
// resolving it separately and risking the two drifting apart.
export const resolveHalfDayThresholdHours = (
  shift?: { fullDayHours?: number | null; halfDayAfter?: number | null } | null,
  company?: { autoHalfDayAfter?: number | null } | null
): number => {
  const fullDayThreshold = shift?.fullDayHours && shift.fullDayHours > 0 ? shift.fullDayHours : 8;
  const companyHalfDayHours = company?.autoHalfDayAfter && company.autoHalfDayAfter > 0
    ? company.autoHalfDayAfter / 60
    : null;
  return shift?.halfDayAfter && shift.halfDayAfter > 0
    ? shift.halfDayAfter
    : companyHalfDayHours ?? fullDayThreshold / 2;
};

export const getDayTypeFromWorkingHours = (
  workingHours: number,
  shift?: { fullDayHours?: number | null; halfDayAfter?: number | null } | null,
  company?: { autoHalfDayAfter?: number | null } | null
): "full_day" | "half_day" | "short_leave" => {
  const fullDayThreshold = shift?.fullDayHours && shift.fullDayHours > 0 ? shift.fullDayHours : 8;
  const halfDayThreshold = resolveHalfDayThresholdHours(shift, company);
  if (workingHours < Math.min(3, halfDayThreshold)) return "short_leave";
  if (workingHours < fullDayThreshold) return "half_day";
  return "full_day";
};

// Prefix marking a day an admin set by hand (Mark Attendance). Such a day is
// never re-classified automatically — see applyDayClassification.
export const MANUAL_REASON_PREFIX = "Manual:";

const isManualOrRegularized = (row: any) =>
  String(row?.statusReason || "").startsWith(MANUAL_REASON_PREFIX) || row?.attendanceSource === "REGULARIZATION";

// The approved half-day / short leave covering `date`, if any (full-day
// leave days are blocked from punch-in, so they never reach classification).
const findApprovedPartialLeave = async (employeeId: number, date: string) => {
  const leave: any = await Leave.findOne({
    where: {
      employee_id: employeeId,
      status: "approved",
      leave_type: { [Op.in]: ["half_day", "short_leave"] },
      from_date: { [Op.lte]: date },
      to_date: { [Op.gte]: date },
    },
    order: [["updatedAt", "DESC"]],
  });
  if (!leave) return null;
  return {
    kind: leave.leave_type as "half_day" | "short_leave",
    session: leave.leaveSession ?? null,
    durationMinutes: leave.durationMinutes ?? null,
  };
};

// ONE authoritative day classification, used by punch-out and the auto
// punch-out job alike. Looks at every punch session of the employee's day
// (a day can now have several), so a lunch-break punch-out/in no longer
// makes the day look like a half day.
//
//   - A day with a manual admin mark or an approved regularization is left
//     exactly as it is (manual > computed).
//   - With a saved attendance policy → classifyAttendanceDay (strict /
//     flexible rules, breaks, partial leave, late/early flags).
//   - Without one → the previous shift/company thresholds
//     (getDayTypeFromWorkingHours / resolveHalfDayThresholdHours), applied to
//     the day's total hours. Behaviour for such companies is unchanged
//     except that all of the day's sessions now count.
//
// The day's result is written to every closed session row of that day, so
// the register, reports and APIs can't show contradictory statuses.
// Overtime is stored once, on the latest session.
export const applyDayClassification = async (params: {
  employeeId: number;
  date: string;
  shift: any;
  company: any;
  missedPunchOut?: boolean;
  // Set only by an approved regularization, to classify the corrected times
  // once. Automatic runs (punch-out, the nightly job) never pass it, so they
  // still leave a regularized day alone; a manually marked day is never
  // recalculated either way.
  includeRegularized?: boolean;
}) => {
  const { employeeId, date, shift, company } = params;
  const rows: any[] = await AttendanceRepo.findAttendanceRowsForDate(employeeId, date);
  const sessions = rows.filter((r) => r.punch_in && r.punch_out && r.status !== "leaveApproved");

  const isManual = (r: any) => String(r?.statusReason || "").startsWith(MANUAL_REASON_PREFIX);
  if (rows.some((r) => (params.includeRegularized ? isManual(r) : isManualOrRegularized(r)))) {
    // Keep the corrected day; just make sure a newly closed session isn't
    // left looking "in progress".
    for (const r of sessions) {
      if (r.status === "present") {
        await r.update({ status: "out", statusReason: "Day was corrected manually — not recalculated" });
      }
    }
    return null;
  }

  const policy = await resolvePolicy(company?.id ?? shift?.companyId ?? null, shift?.id ?? null, date);
  const latestId = sessions.length ? sessions[sessions.length - 1].id : null;

  // A system (auto) punch-out isn't real work up to 23:59: such a session
  // counts only its in-shift part (legacy) / up to shift end (policy) —
  // the same protection the auto punch-out job always applied.
  const window = shiftWindowOn(shift, date);
  if (!policy) {
    const hours = Number(
      sessions
        .reduce((sum, r) => sum + (r.autoPunchedOut
          ? computeShiftOverlapHours(shift, date, new Date(r.punch_in), new Date(r.punch_out), Number(r.working_hours) || 0)
          : Number(r.working_hours) || 0), 0)
        .toFixed(2)
    );
    const officeHours = shift?.workingHours && shift.workingHours > 0 ? shift.workingHours : 8;
    const overtime = company?.overtimeAllowed && hours > officeHours ? Number((hours - officeHours).toFixed(2)) : 0;
    const dayType = getDayTypeFromWorkingHours(hours, shift, company);
    const status = hours < resolveHalfDayThresholdHours(shift, company) ? "absent" : "out";
    const reason = `${hours} h worked across ${sessions.length} session${sessions.length === 1 ? "" : "s"} (shift rules)`;
    // FIX: an approved regularization kept the late flag of the ORIGINAL
    // check-in (e.g. 13:15 corrected to 09:30 stayed "Late"), so the day was
    // still counted late in the register and reports. With the corrected
    // times, judge the day's first check-in again with the punch-in rule
    // (shift start + company grace). Only on regularization — a normal
    // punch-out keeps the flag set at punch-in.
    const firstSession = params.includeRegularized && sessions.length
      ? sessions.reduce((a, b) => (new Date(b.punch_in) < new Date(a.punch_in) ? b : a))
      : null;
    const lateNow = firstSession
      ? isLateArrival(date, firstSession.punch_in, shift?.startTime, company?.lateMarkAfter ?? 0)
      : null;
    for (const r of sessions) {
      await r.update({
        dayType, status, statusReason: reason, attendancePolicyId: null, overtime: r.id === latestId ? overtime : 0,
        ...(firstSession ? { late: r.id === firstSession.id ? lateNow : false } : {}),
      });
    }
    return { status, dayType, reason, eligibleHours: hours, policyId: null };
  }

  const leave = await findApprovedPartialLeave(employeeId, date);
  const priorLateDaysThisMonth = policy.config.lateCount.enabled
    ? await AttendanceRepo.countLateDaysInMonthBefore(employeeId, date)
    : 0;
  const result = classifyAttendanceDay({
    mode: policy.mode,
    config: policy.config,
    shift: window,
    sessions: sessions.map((r) => {
      const punchIn = new Date(r.punch_in);
      let punchOut = new Date(r.punch_out);
      if (r.autoPunchedOut && window?.end && punchIn < window.end && punchOut > window.end) punchOut = window.end;
      return { punchIn, punchOut, autoPunchedOut: !!r.autoPunchedOut };
    }),
    leave,
    missedPunchOut: params.missedPunchOut,
    priorLateDaysThisMonth,
  });
  const dayType = result.dayType;
  const status = result.status === "leaveApproved" ? "out" : result.status;
  for (const r of sessions) {
    const isLatest = r.id === latestId;
    await r.update({
      dayType,
      status,
      statusReason: result.reason,
      attendancePolicyId: policy.id,
      overtime: isLatest ? result.overtimeHours : 0,
      earlyDeparture: isLatest ? result.earlyDeparture : false,
      ...(r.id === sessions[0].id ? { late: result.late } : {}),
    });
  }
  // The never-closed session of a missed punch-out carries the same day
  // result — it's the day's newest row, which the register shows — so a day
  // whose earlier sessions were completed isn't left showing "absent".
  if (params.missedPunchOut) {
    for (const r of rows) {
      // Only rows the auto punch-out job already closed as missed — never a
      // session that is still running ("present").
      if (!r.punch_in || r.punch_out || r.status !== "absent" || isManualOrRegularized(r)) continue;
      await r.update({ dayType, status, statusReason: result.reason, attendancePolicyId: policy.id, overtime: 0, earlyDeparture: false });
    }
  }
  // Comp-off for work on a weekly off / holiday (policy compOff rule). A
  // failure here must never undo or block the punch-out itself.
  if (policy.config.compOff.enabled) {
    try {
      await recordCompOffForDay({ employeeId, companyId: company?.id ?? shift?.companyId ?? null, date, policy, dayType });
    } catch (err) {
      console.error(`Comp-off update failed for employee ${employeeId} on ${date}:`, err);
    }
  }
  return { ...result, status, policyId: policy.id };
};

// Classifies a day once after a regularization is approved, so its day type
// (full / half / short) follows the corrected times instead of whatever the
// day was classified as before the correction.
export const reclassifyRegularizedDay = async (employeeId: number, date: string, callerCompanyId: number | null) => {
  const { shift, company } = await resolveAttendanceContext(employeeId, callerCompanyId);
  return applyDayClassification({ employeeId, date, shift, company, includeRegularized: true });
};

export const attendancePunchOut = async (finalUserId: number, callerCompanyId: number | null, body: any, files?: any[]) => {
  const { punch_out, AttendanceId, latitude_out, longitude_out } = body || {};

  if (!punch_out) throw new ServiceError("Punch-out time is required");

  if ((latitude_out !== undefined && latitude_out !== null) || (longitude_out !== undefined && longitude_out !== null)) {
    if (!isValidCoordinate(latitude_out, longitude_out)) {
      throw new ServiceError("Invalid location coordinates");
    }
  }

  // FIX: was formatLocalDate(new Date()) — OS-timezone-dependent (only
  // correct here because this dev machine's OS tz happens to be IST); not
  // guaranteed on the production host. getISTDateString() resolves "today"
  // via explicit +5:30 offset arithmetic, deployment-proof regardless of
  // the server's OS timezone.
  const today = getISTDateString();
  const attendance = await AttendanceRepo.findActivePunchSessionById(finalUserId, today, AttendanceId);
  if (!attendance) throw new ServiceError("No active punch-in record found. Please punch-in first.");

  const punchInTime = new Date(attendance.punch_in as Date);
  let punchOutTime = new Date(punch_out);
  if (isNaN(punchOutTime.getTime())) throw new ServiceError("Punch-out time is invalid");

  if (punchOutTime < punchInTime) throw new ServiceError("Punch-out must be after punch-in");

  // FIX: a session left open on an earlier day (the app can close it by
  // AttendanceId on a later day) used to take the punch-out time as sent —
  // closing yesterday's 09:30 session at 18:00 today counted ~32 hours as
  // worked. It is now capped at the end of the session's OWN day (IST), and
  // the reason says so.
  const sessionDate = String(attendance.date).slice(0, 10);
  let closedLate = false;
  if (sessionDate < today) {
    const sessionDayEnd = new Date(`${sessionDate}T23:59:59.000+05:30`);
    if (punchOutTime > sessionDayEnd) {
      punchOutTime = sessionDayEnd;
      closedLate = true;
    }
  }

  // Attendance Security — device binding (same check as punch-in, since a
  // revoked/untrusted device must not be able to punch out either) and
  // punch-out geofencing, which is its OWN independent toggle
  // (isPunchOutGeofenceRequired) — deliberately does NOT inherit punch-in's
  // isGeofenceRequired, per the Attendance Security module spec.
  const securityFlagsOut = await AttendanceSecurity.getUserSecurityFlags(finalUserId);
  if (securityFlagsOut.isDeviceSecurityRequired) {
    await AttendanceSecurity.checkDeviceSecurity(finalUserId, callerCompanyId, body?.deviceId, body?.deviceName, body?.deviceType);
  }

  let userGeoFenceOut: { enforced: boolean; verified?: boolean; distanceMeters?: number; radiusMeters?: number } = {
    enforced: false,
  };
  if (securityFlagsOut.isPunchOutGeofenceRequired) {
    try {
      userGeoFenceOut = await checkUserGeoFencing(finalUserId, latitude_out, longitude_out, {
        requiredFlag: "isPunchOutGeofenceRequired",
      });
      AttendanceSecurity.logSecurityEvent({
        userId: finalUserId,
        companyId: callerCompanyId,
        actorId: finalUserId,
        eventType: "PUNCH_OUT_GEOFENCE_PASSED",
      });
    } catch (err) {
      if (err instanceof ServiceError && err.meta?.distanceMeters != null) {
        AttendanceSecurity.logSecurityEvent({
          userId: finalUserId,
          companyId: callerCompanyId,
          actorId: finalUserId,
          eventType: "PUNCH_OUT_GEOFENCE_FAILED",
          metadata: err.meta,
        });
        // Punch-out-specific copy (required radius + current distance,
        // spec item 17) — punch-in's own geofence message is untouched.
        throw new ServiceError(
          `You are outside the allowed punch-out location.\n\nRequired: Within ${Math.round(err.meta.radiusMeters)}m of the assigned location.\nCurrent distance: ${Math.round(err.meta.distanceMeters)}m.`,
          400,
          err.meta
        );
      }
      throw err;
    }
  }

  const diffMs = punchOutTime.getTime() - punchInTime.getTime();
  const workingHours = diffMs / (1000 * 60 * 60);
  const workingHoursRounded = Number(workingHours.toFixed(2));

  const { shift, company } = await resolveAttendanceContext(Number(finalUserId), callerCompanyId);

  // Attendance policy: early punch-out before the shift ends (minus the
  // grace period) can be blocked — the employee then submits a
  // regularization instead. Checked against the server clock, and only for
  // a session of today (a forgotten older session can always be closed).
  const punchOutPolicy = await resolvePolicy(company?.id ?? null, shift?.id ?? null, sessionDate);
  if (
    punchOutPolicy && sessionDate === today && punchOutPolicy.config.punchOut.beforeShiftEnd === "block" &&
    !isFlexibleTiming(punchOutPolicy.mode, punchOutPolicy.config)
  ) {
    const window = shiftWindowOn(shift, sessionDate);
    const graceMs = punchOutPolicy.config.earlyDepartureGraceMinutes * 60000;
    if (window?.end && Date.now() < window.end.getTime() - graceMs) {
      throw new ServiceError(
        "Punch-out is before your shift end. Please contact your manager or submit a regularization request.",
        400,
        { code: "EARLY_PUNCH_OUT_BLOCKED" }
      );
    }
  }

  // Overtime — only computed when the company has opted in; baseline from
  // the employee's shift working-hours, falling back to 8h.
  const overtimeAllowed = company?.overtimeAllowed ?? false;
  const officeHours = shift?.workingHours && shift.workingHours > 0 ? shift.workingHours : 8;
  const overtime =
    overtimeAllowed && workingHoursRounded > officeHours
      ? Number((workingHoursRounded - officeHours).toFixed(2))
      : 0;

  attendance.punch_out = punchOutTime;
  // Session length (overtime baseline, "Session Hours" display) stays the
  // raw clocked duration, unchanged.
  attendance.working_hours = workingHoursRounded;
  attendance.overtime = overtime;
  attendance.latitude_out = latitude_out;
  attendance.longitude_out = longitude_out;
  attendance.punchOutDeviceId = body?.deviceId ?? null;
  attendance.locationNameOut = isValidCoordinate(latitude_out, longitude_out)
    ? await resolveAttendanceLocationName(latitude_out, longitude_out, company?.id ?? null)
    : null;

  // Punch-out photo(s) — optional (no "required" toggle for punch-out, unlike
  // punch-in's isAttendancePhotoRequired), stored as an array on
  // attendancePhotoOut. Punch-in's attendancePhoto field/flow is untouched.
  if (files && files.length > 0) {
    attendance.attendancePhotoOut = files.map((f: any) => f.location).filter(Boolean);
    AttendanceSecurity.logSecurityEvent({
      userId: finalUserId,
      companyId: callerCompanyId,
      actorId: finalUserId,
      eventType: "PHOTO_UPLOADED",
    });
  }

  if (userGeoFenceOut.enforced) {
    attendance.geoFencingEnabled = true;
    attendance.geoFencingVerified = !!userGeoFenceOut.verified;
    attendance.geoFenceDistance = userGeoFenceOut.distanceMeters ?? null;
  }

  // The session is closed here; the DAY's status (all of today's sessions,
  // the company's attendance policy if one is saved, else the previous
  // shift thresholds on total hours worked) is set right after saving by
  // applyDayClassification — the single classification path shared with the
  // auto punch-out job. "out" is only the interim value.
  attendance.status = "out";
  if (closedLate) {
    attendance.statusReason = "Closed on a later day — punch-out capped at the end of the session's own day";
  }

  // ── Sale Person daily travel: close out the day's journey ────────────────
  // Attendance-In -> Meeting-1 and Meeting -> Meeting legs are already
  // computed and stored on each Meeting row as they happen (see
  // app/controller/user.ts's EndMeeting). The only leg still missing at
  // punch-out time is the closing one — last completed meeting (or, with no
  // meetings today, nowhere) -> Attendance Out.
  // The session's own date, not "today" — a session closed on a later day
  // must pick up its own day's meetings.
  await applyTravelSummaryOnPunchOut(attendance, finalUserId, sessionDate, company);

  await attendance.save();

  await applyDayClassification({ employeeId: Number(finalUserId), date: sessionDate, shift, company });
  await attendance.reload();

  AttendanceSecurity.logSecurityEvent({
    userId: finalUserId,
    companyId: callerCompanyId,
    actorId: finalUserId,
    eventType: "ATTENDANCE_MARKED",
    attendanceId: attendance.id,
    message: "Punch-out",
  });

  return attendance;
};

// Exported for reuse by the travel summary read path (see
// getSalesPersonTravelSummary below) so a summary requested before punch-out
// can show the same "no_meetings" / "failed" / "calculated" semantics
// without duplicating this logic.
export const applyTravelSummaryOnPunchOut = async (
  attendance: any,
  finalUserId: number,
  today: string,
  company: { id?: number; vehicleAllowanceRatePerKm?: number | null } | null | undefined
) => {
  const startOfDay = new Date(`${today}T00:00:00.000+05:30`);
  const endOfDay = new Date(`${today}T23:59:59.999+05:30`);

  // Meetings first: a day with no completed meeting is "no_meetings" whether
  // or not the punch-out carried a location (it used to be "failed" when the
  // location was missing, which read as an error on an ordinary office day).
  const lastMeeting: any = await Meeting.findOne({
    where: {
      userId: finalUserId,
      status: "out",
      meetingTimeOut: { [Op.between]: [startOfDay, endOfDay] },
    },
    attributes: ["id", "latitude_out", "longitude_out", "totalDistance", "meetingTimeOut"],
    order: [["meetingTimeOut", "DESC"]],
  });

  // The rate effective ON `today` (this attendance row's own date) — never
  // blindly the company's current rate — is what gets locked onto the row.
  const resolveRate = async () =>
    company?.id != null
      ? await findEffectiveVehicleAllowanceRateForDate(company.id, today, finalUserId)
      : company?.vehicleAllowanceRatePerKm;

  if (!lastMeeting) {
    // No meetings today — the journey (Attendance In -> meetings ->
    // Attendance Out) never left the starting point in any measurable way.
    attendance.lastMeetingId = null;
    attendance.finalLegDistanceKm = null;
    attendance.totalTravelDistanceKm = 0;
    attendance.distanceCalculationStatus = TRAVEL_STATUS.NO_MEETINGS;
  } else {
    attendance.lastMeetingId = lastMeeting.id;
    const previousTotalKm = parseDistanceStringToKm(lastMeeting.totalDistance);

    // A corrected day keeps its ORIGINAL punch-out GPS; when that was taken
    // before the last meeting's checkout it isn't where the day ended, so it
    // is treated like a punch-out without a location (held, not paid).
    if (
      attendance.autoPunchedOut ||
      !isValidCoordinate(attendance.latitude_out, attendance.longitude_out) ||
      punchOutGpsPredatesLastMeeting(attendance.originalPunchOut, lastMeeting.meetingTimeOut)
    ) {
      // Forgotten punch-out (system 23:59 close) or a punch-out without a
      // location: the meeting legs are real, measured distances, but the
      // last leg (last meeting -> Attendance Out) can't be measured. Save the
      // measured part as "partial" and HOLD the allowance (null) until an
      // admin approves it — a forgotten punch-out must never pay out on its
      // own. The day's rate is still locked now so approval uses it.
      attendance.finalLegDistanceKm = null;
      attendance.totalTravelDistanceKm = Number(previousTotalKm.toFixed(3));
      attendance.distanceCalculationStatus = TRAVEL_STATUS.PARTIAL;
      const rate = await resolveRate();
      attendance.vehicleAllowanceRateApplied = rate ?? null;
      attendance.vehicleAllowance = null;
      return;
    }

    if (!isValidCoordinate(lastMeeting.latitude_out, lastMeeting.longitude_out)) {
      attendance.distanceCalculationStatus = TRAVEL_STATUS.FAILED;
    } else {
      const result = await calculateDrivingDistanceKm(
        lastMeeting.latitude_out,
        lastMeeting.longitude_out,
        attendance.latitude_out,
        attendance.longitude_out
      );

      // GPS sanity check: this leg can't have covered more ground than the
      // elapsed clock time allows for ordinary road travel. A violation
      // means the Attendance-Out (or last meeting's checkout) coordinate is
      // a bad GPS fix, not a real 250km detour — treat it the same as an
      // API failure below rather than saving a number nobody can trust.
      const punchOutAt = attendance.punch_out ? new Date(attendance.punch_out).getTime() : null;
      const elapsedMs = lastMeeting.meetingTimeOut && punchOutAt != null
        ? punchOutAt - new Date(lastMeeting.meetingTimeOut).getTime()
        : null;
      const resultKm = result.success && result.km != null ? result.km : null;
      const plausible = resultKm != null && elapsedMs != null && isPlausibleLeg(resultKm, elapsedMs);

      if (resultKm != null && !plausible) {
        console.warn(
          `applyTravelSummaryOnPunchOut: implausible final leg for user ${finalUserId} on ${today}: ${resultKm} km in ${elapsedMs != null ? (elapsedMs / 60000).toFixed(1) : "?"} min — flagging instead of saving.`
        );
      }

      if (plausible && resultKm != null) {
        attendance.finalLegDistanceKm = resultKm;
        attendance.totalTravelDistanceKm = Number((previousTotalKm + resultKm).toFixed(3));
        attendance.distanceCalculationStatus = TRAVEL_STATUS.CALCULATED;
      } else {
        // A Google API failure (or an implausible GPS fix) must never
        // silently become a fake 0km — leave the distance fields null and
        // mark it failed so the views show "Unavailable" and a retry.
        attendance.finalLegDistanceKm = null;
        attendance.totalTravelDistanceKm = null;
        attendance.vehicleAllowance = null;
        attendance.distanceCalculationStatus = TRAVEL_STATUS.FAILED;
      }
    }
  }

  const rate = await resolveRate();
  if (rate != null && attendance.totalTravelDistanceKm != null) {
    attendance.vehicleAllowanceRateApplied = rate;
    attendance.vehicleAllowance = Number((attendance.totalTravelDistanceKm * rate).toFixed(2));
  }
};

// Every column the travel close-out writes — saved with { fields } by callers
// that run it outside the normal punch-out save (auto punch-out, corrections,
// recalculation), so nothing else on the row is touched.
export const TRAVEL_FIELDS = [
  "lastMeetingId",
  "finalLegDistanceKm",
  "totalTravelDistanceKm",
  "vehicleAllowanceRateApplied",
  "vehicleAllowance",
  "distanceCalculationStatus",
] as const;

// Close out a day's travel for a session that was closed some other way than
// the employee's own punch-out (auto punch-out, approved correction). Never
// throws — attendance must not fail because of travel; errors are logged.
export const finalizeTravelForAttendanceRow = async (
  attendanceId: number,
  companyId?: number | null,
  // An approved correction changed the day's times: a "no_meetings" day saved
  // at the old punch-out is re-worked too (never a paid or decided day), and
  // the change is written to attendance_audit_logs.
  opts: { afterCorrection?: boolean; actorId?: number | null } = {}
) => {
  try {
    const row: any = await Attendance.findByPk(attendanceId);
    // A missed punch-out closed under "mark absent" has no punch_out but is a
    // closed day: its travel is worked out the same way (held for approval,
    // since there is no punch-out location).
    if (!row || !isClosedTravelDay(row)) return null;
    const allowed = opts.afterCorrection
      ? canRecalculateAfterCorrection(row.distanceCalculationStatus)
      : !row.distanceCalculationStatus || RECALCULABLE_STATUSES.has(row.distanceCalculationStatus);
    if (!allowed) return row;
    const before = { status: row.distanceCalculationStatus ?? null, km: row.totalTravelDistanceKm ?? null, allowance: row.vehicleAllowance ?? null };
    const date = row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10);
    let cid = companyId ?? null;
    if (cid == null) {
      const u: any = await User.findByPk(row.employee_id, { attributes: ["id", "role", "tenantId"] });
      cid = u ? await resolveCompanyId(Number(u.id), String(u.role), null).catch(() => null) : null;
    }
    await applyTravelSummaryOnPunchOut(row, Number(row.employee_id), date, cid != null ? { id: cid } : null);
    await row.save({ fields: [...TRAVEL_FIELDS] });
    if (opts.afterCorrection && before.status !== row.distanceCalculationStatus) {
      AttendanceSecurity.logSecurityEvent({
        userId: Number(row.employee_id),
        companyId: cid,
        actorId: opts.actorId ?? null,
        eventType: "TRAVEL_RECALCULATED",
        attendanceId: row.id,
        message: "Travel re-worked after an approved attendance correction",
        metadata: {
          date,
          reason: "attendance_correction",
          before,
          after: { status: row.distanceCalculationStatus, km: row.totalTravelDistanceKm ?? null, allowance: row.vehicleAllowance ?? null },
        },
      });
    }
    return row;
  } catch (err) {
    console.error(`finalizeTravelForAttendanceRow(${attendanceId}) failed (non-blocking):`, err);
    return null;
  }
};

// ---- Sale Person daily travel summary ----

export const getMyTravelSummary = async (finalUserId: number, date: string, companyId?: number | null) => {
  return getSalesPersonTravelSummary(finalUserId, date, companyId);
};

export const getMyTravelSummaryRange = async (finalUserId: number, startDate: string, endDate: string, companyId?: number | null) => {
  return getSalesPersonTravelSummaryRange(finalUserId, startDate, endDate, companyId);
};

// Admin/manager view — company-scoped: the target must actually be a member
// of the caller's team (same rule getAttendance/getCompanyScopedChildUserIds
// already enforce everywhere else), so an admin can never pull another
// company's Sale Person's GPS trail by guessing a userId.
export const getSalesPersonTravelForAdmin = async (
  loggedInId: number,
  callerCompanyId: number | null,
  targetUserId: number,
  date: string
) => {
  const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId));
  if (targetUserId !== loggedInId && !childIds.includes(targetUserId)) {
    throw new ServiceError("You do not have access to this user's travel data", 403);
  }
  // The target is in the caller's company (checked above), so its rate
  // history applies — not the tenantId fallback that always read ₹10.
  return getSalesPersonTravelSummary(targetUserId, date, callerCompanyId);
};

// Manager/admin "My Team" travel overview (spec item 52) — one row per
// direct-report employee for the given date, so a manager can scan
// everyone's meetings/distance/allowance before drilling into one person's
// full journey. Company-scoped via the same getCompanyScopedChildUserIds
// used by getSalesPersonTravelForAdmin, so it can never leak another
// manager's/tenant's team.
export const getTeamTravelSummary = async (
  loggedInId: number,
  callerCompanyId: number | null,
  date: string,
  options?: { page?: number; limit?: number; search?: string }
) => {
  const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId));
  if (childIds.length === 0) return [];

  const userWhere: any = { id: { [Op.in]: childIds }, role: "employee", status: { [Op.ne]: "delete" } };
  if (options?.search && options.search.trim()) {
    const search = options.search.trim();
    userWhere[Op.or] = [
      { firstName: { [Op.iLike]: `%${search}%` } },
      { lastName: { [Op.iLike]: `%${search}%` } },
      { email: { [Op.iLike]: `%${search}%` } },
      // EMP code + company Employee ID (DVT160)
      ...employeeIdSearchConditions(search),
    ];
  }

  const salesPersons = await User.findAll({
    where: userWhere,
    attributes: ["id", "firstName", "lastName", "email"],
  });
  if (salesPersons.length === 0) return [];

  const salesPersonIds = salesPersons.map((u) => u.id as number);

  const attendanceRows = await Attendance.findAll({
    where: { employee_id: { [Op.in]: salesPersonIds }, date },
    attributes: ["employee_id", "punch_in", "punch_out", "totalTravelDistanceKm", "vehicleAllowance", "vehicleAllowanceRateApplied", "distanceCalculationStatus"],
    // Oldest → newest: with several punch sessions in a day the Map below
    // keeps the LATEST one, whose travel total already covers the whole day.
    order: [["id", "ASC"]],
  });
  const attendanceByUser = new Map(attendanceRows.map((a: any) => [a.employee_id, a]));

  const startOfDay = new Date(`${date}T00:00:00.000+05:30`);
  const endOfDay = new Date(`${date}T23:59:59.999+05:30`);
  const meetingCounts = await Meeting.findAll({
    where: {
      userId: { [Op.in]: salesPersonIds },
      meetingTimeIn: { [Op.between]: [startOfDay, endOfDay] },
    },
    attributes: ["userId", [fn("COUNT", col("id")), "count"]],
    group: ["userId"],
    raw: true,
  });
  const meetingCountByUser = new Map(meetingCounts.map((r: any) => [Number(r.userId), Number(r.count)]));

  return salesPersons.map((u: any) => {
    const att: any = attendanceByUser.get(u.id);
    return {
      userId: u.id,
      name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email,
      email: u.email,
      punchIn: att?.punch_in ?? null,
      punchOut: att?.punch_out ?? null,
      meetingsCount: meetingCountByUser.get(u.id) || 0,
      totalDistanceKm: att?.totalTravelDistanceKm ?? null,
      vehicleAllowance: att?.vehicleAllowance ?? null,
      vehicleAllowanceRateApplied: att?.vehicleAllowanceRateApplied ?? null,
      allowanceRate: att?.vehicleAllowanceRateApplied ?? null,
      distanceCalculationStatus: att?.distanceCalculationStatus ?? null,
      hasAttendance: !!att,
    };
  });
};

export const getTodayAttendance = async (finalUserId: number) => {
  // FIX: was formatLocalDate(new Date()) — OS-timezone-dependent (only
  // correct here because this dev machine's OS tz happens to be IST); not
  // guaranteed on the production host. getISTDateString() resolves "today"
  // via explicit +5:30 offset arithmetic, deployment-proof regardless of
  // the server's OS timezone.
  const today = getISTDateString();
  const [record, todayLeaveRows] = await Promise.all([
    AttendanceRepo.findLatestAttendanceForDate(finalUserId, today),
    Leave.findAll({
      where: {
        employee_id: finalUserId,
        status: { [Op.in]: ["pending", "approved", "rejected"] },
        from_date: { [Op.lte]: today },
        to_date: { [Op.gte]: today },
      },
      attributes: ["id", "leave_type", "from_date", "to_date", "reason", "status", "companyLeaveId", "updatedAt"],
      include: [{ model: CompanyLeave, as: "leaveTypeRef", attributes: ["id", "leaveName", "leaveCode", "isPaid"] }],
      order: [["updatedAt", "DESC"]],
    }),
  ]);

  // An active (approved/pending) leave wins over an older rejected one for the same day.
  const statusRank: Record<string, number> = { approved: 0, pending: 1, rejected: 2 };
  const todayLeaveRow = [...todayLeaveRows].sort(
    (a: any, b: any) => (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9)
  )[0];
  const todayLeave = todayLeaveRow ? todayLeaveRow.get({ plain: true }) : null;

  // Additive fields for the employee attendance screen: their shift, the
  // day's completed hours across all sessions, and a read-only summary of
  // the attendance policy that applies to them (null = none saved).
  const { shift, company } = await resolveAttendanceContext(Number(finalUserId));
  const [todaysRows, policy] = await Promise.all([
    AttendanceRepo.findAttendanceRowsForDate(finalUserId, today),
    getMyPolicySummary((company as any)?.id ?? (shift as any)?.companyId ?? null, shift, today),
  ]);
  const completedHours = Number(
    (todaysRows as any[]).filter((r) => r.punch_in && r.punch_out).reduce((sum, r) => sum + (Number(r.working_hours) || 0), 0).toFixed(2)
  );
  const extras = {
    shift: shift ? { id: shift.id, shiftName: shift.shiftName, startTime: shift.startTime, endTime: shift.endTime, workingHours: shift.workingHours ?? null } : null,
    daySummary: { sessions: (todaysRows as any[]).filter((r) => r.punch_in).length, completedHours },
    attendancePolicy: policy,
  };

  // A leave applied for today still shows, even before any punch-in.
  if (!record) {
    if (!todayLeave) throw new ServiceError("No attendance found for today", 400, extras);
    return { punch_in: null, punch_out: null, todayLeave, ...extras };
  }
  const plain = typeof (record as any).get === "function" ? (record as any).get({ plain: true }) : record;
  return { ...plain, todayLeave, ...extras };
};

// Company holidays for the month the attendance list is showing. The mobile
// app drives /api/attendancelist as a month calendar (?month=&year=), and a
// holiday has to render as a non-working day there rather than as a blank
// (or "absent") cell — but holidays live in their own table, not in
// Attendance, so the list alone can't tell the two apart. Returned as a
// sibling `holidays` array keyed by "YYYY-MM-DD" dates so the caller can
// overlay them on the same month grid without a second round trip.
// Falls back to the current IST month when no month/year is supplied (the
// same month withuserlogin's default page would be showing).
export const getHolidaysForAttendanceMonth = async (
  finalUserId: number,
  callerCompanyId: number | null,
  query: any
) => {
  if (!callerCompanyId) return [];

  const now = getISTDateString();
  const year = Number(query?.year) || Number(now.slice(0, 4));
  const month = Number(query?.month) || Number(now.slice(5, 7));
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return [];

  const mm = String(month).padStart(2, "0");
  const startDate = `${year}-${mm}-01`;
  // Date.UTC(y, month, 0) = last day of `month` (month is 1-based here, so
  // this is day 0 of the NEXT month), read back in UTC so the server's OS
  // timezone can't shift it to the 30th/1st.
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const endDate = `${year}-${mm}-${String(lastDay).padStart(2, "0")}`;

  const [user, rows] = await Promise.all([
    User.findByPk(finalUserId, { attributes: ["id", "branchId"] }) as any,
    AttendanceRepo.findCompanyHolidaysInRange({
      companyId: Number(callerCompanyId),
      startDate,
      endDate,
    }),
  ]);
  const myBranchId = user?.branchId ? Number(user.branchId) : null;

  // createHolidays writes one row per selected branch, so the same holiday can
  // come back several times for one date. Collapse to one entry per
  // date+name, preferring the row for the caller's own branch (then a
  // company-wide branchId = null row) so the calendar shows each holiday once.
  const byDay = new Map<string, any>();
  for (const row of rows as any[]) {
    const plain = typeof row.get === "function" ? row.get({ plain: true }) : row;
    // DATEONLY already comes back as a plain "YYYY-MM-DD" string.
    const key = `${plain.holidayDate}|${plain.holidayName}`;
    const rank = (b: any) => (myBranchId && Number(b) === myBranchId ? 0 : b == null ? 1 : 2);
    const existing = byDay.get(key);
    if (existing && rank(existing.branchId) <= rank(plain.branchId)) continue;
    byDay.set(key, {
      id: plain.id,
      holidayDate: plain.holidayDate,
      holidayName: plain.holidayName,
      holidayType: plain.holidayType,
      description: plain.description ?? null,
      branchId: plain.branchId ?? null,
    });
  }

  return [...byDay.values()].sort((a, b) => String(a.holidayDate).localeCompare(String(b.holidayDate)));
};

// ════════════════════════════════════════════════════════════════════════
// Field Operations — travel log, recalculation and held-allowance decisions
// ════════════════════════════════════════════════════════════════════════
// Scope everywhere: the caller's company-scoped team (same rule as
// getSalesPersonTravelForAdmin). Writes are admin/owner only (route guard)
// and every write is recorded in attendance_audit_logs.

const TRAVEL_RANGE_MAX_DAYS = 62;
const TRAVEL_RECALC_MAX_ROWS = 300;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const daysBetween = (from: string, to: string) =>
  Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400000) + 1;

const assertTravelRange = (from: string, to: string) => {
  if (!ISO_DAY.test(from) || !ISO_DAY.test(to)) throw new ServiceError("from and to must be YYYY-MM-DD");
  if (to < from) throw new ServiceError("'to' must be on or after 'from'");
  if (daysBetween(from, to) > TRAVEL_RANGE_MAX_DAYS) {
    throw new ServiceError(`Pick at most ${TRAVEL_RANGE_MAX_DAYS} days at a time`);
  }
};

const travelTeamIds = async (loggedInId: number, callerCompanyId: number | null) =>
  dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId));

const dateOnly = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

// What a day's status means on screen. Stored values pass through; a
// missing one is "not_calculated" (closed day) or "in_progress" (open day).
const normalizedTravelStatus = (row: any): string =>
  row?.distanceCalculationStatus || (isClosedTravelDay(row) ? "not_calculated" : "in_progress");

// Day-level travel facts for a person-day row (shared by the log and totals).
const travelDayFacts = (row: any) => {
  const status = normalizedTravelStatus(row);
  const km = row?.totalTravelDistanceKm != null ? Number(row.totalTravelDistanceKm) : null;
  const rate = row?.vehicleAllowanceRateApplied != null ? Number(row.vehicleAllowanceRateApplied) : null;
  const isFinal = FINAL_ALLOWANCE_STATUSES.has(status);
  const isHeld = status === TRAVEL_STATUS.PARTIAL;
  return {
    status,
    distanceKm: isFinal || isHeld ? km : null,
    rate,
    allowance: isFinal ? Number(row?.vehicleAllowance ?? 0) : null,
    heldAllowance: isHeld && km != null && rate != null ? Number((km * rate).toFixed(2)) : null,
    isFinal,
    isHeld,
  };
};

// Daily Mileage Logs for a date range — one row per person-day that has an
// attendance session (the latest session of the day carries the day's travel).
export const getTeamTravelLog = async (
  loggedInId: number,
  callerCompanyId: number | null,
  from: string,
  to: string,
  options?: { search?: string; userId?: number }
) => {
  assertTravelRange(from, to);
  const teamIds = await travelTeamIds(loggedInId, callerCompanyId);
  const emptyTotals = {
    people: 0, days: 0, distanceKm: 0, allowance: 0, heldDays: 0, heldAllowance: 0,
    notCalculatedDays: 0, failedDays: 0, openMeetingDays: 0, needsAttention: 0,
  };
  if (teamIds.length === 0) return { from, to, rows: [], totals: emptyTotals };

  const userWhere: any = { id: { [Op.in]: teamIds }, role: "employee", status: { [Op.ne]: "delete" } };
  if (options?.userId) userWhere.id = { [Op.in]: teamIds.filter((id) => id === Number(options.userId)) };
  if (options?.search && options.search.trim()) {
    const search = options.search.trim().slice(0, 100);
    userWhere[Op.or] = [
      { firstName: { [Op.iLike]: `%${search}%` } },
      { lastName: { [Op.iLike]: `%${search}%` } },
      { email: { [Op.iLike]: `%${search}%` } },
      ...employeeIdSearchConditions(search),
    ];
  }
  const people: any[] = await User.findAll({ where: userWhere, attributes: ["id", "firstName", "lastName", "email", "employeeCode"] });
  if (people.length === 0) return { from, to, rows: [], totals: emptyTotals };
  const ids = people.map((u) => Number(u.id));
  const personById = new Map(people.map((u) => [Number(u.id), u]));

  const sessions: any[] = await Attendance.findAll({
    where: { employee_id: { [Op.in]: ids }, date: { [Op.between]: [from, to] }, punch_in: { [Op.ne]: null } },
    attributes: [
      "id", "employee_id", "date", "status", "punch_in", "punch_out", "autoPunchedOut", "attendanceSource",
      "totalTravelDistanceKm", "vehicleAllowance", "vehicleAllowanceRateApplied", "distanceCalculationStatus",
    ],
    order: [["id", "ASC"]],
  });
  // Latest session per person-day.
  const dayRow = new Map<string, any>();
  for (const s of sessions) dayRow.set(`${s.employee_id}|${dateOnly(s.date)}`, s);

  const startUtc = new Date(`${from}T00:00:00.000+05:30`);
  const endUtc = new Date(`${to}T23:59:59.999+05:30`);
  const meetingRows: any[] = await sequelize.query(
    `SELECT user_id AS "userId", to_char((meeting_time_in AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS day,
            COUNT(*)::int AS total, COUNT(*) FILTER (WHERE meeting_time_out IS NULL)::int AS open
       FROM meetings
      WHERE user_id IN (:ids) AND meeting_time_in BETWEEN :startUtc AND :endUtc
      GROUP BY 1, 2`,
    { replacements: { ids, startUtc, endUtc }, type: QueryTypes.SELECT }
  );
  const meetingsByDay = new Map(meetingRows.map((m) => [`${m.userId}|${m.day}`, m]));

  // Daily Travel expense claims for the same days, so the log shows whether a
  // day's allowance was already claimed (the claim itself refuses duplicates).
  const claimRows: any[] = await sequelize.query(
    `SELECT DISTINCT ON ("userId", date) id, "userId", date, amount, "approvedByAdmin", "approvedBySuperAdmin"
       FROM expenses
      WHERE "userId" IN (:ids) AND category = :category AND date BETWEEN :from AND :to
        AND "approvedByAdmin" <> 'rejected' AND "approvedBySuperAdmin" <> 'rejected'
      ORDER BY "userId", date, id DESC`,
    { replacements: { ids, category: "Daily Travel & Mileage", from, to }, type: QueryTypes.SELECT }
  );
  const claimByDay = new Map(claimRows.map((c) => [`${c.userId}|${String(c.date).slice(0, 10)}`, c]));

  const rows = [...dayRow.entries()].map(([key, s]) => {
    const [uid, day] = key.split("|");
    const u = personById.get(Number(uid));
    const m = meetingsByDay.get(key);
    const c = claimByDay.get(key);
    const facts = travelDayFacts(s);
    return {
      attendanceId: s.id,
      userId: Number(uid),
      name: [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email,
      email: u?.email ?? null,
      employeeCode: u?.employeeCode ?? null,
      date: day,
      punchIn: s.punch_in,
      punchOut: s.punch_out,
      autoPunchedOut: !!s.autoPunchedOut,
      corrected: s.attendanceSource === "REGULARIZATION",
      meetingsCount: m?.total ?? 0,
      openMeetings: m?.open ?? 0,
      ...facts,
      claim: c
        ? {
            id: c.id,
            amount: c.amount != null ? Number(c.amount) : null,
            status: c.approvedBySuperAdmin === "accepted" ? "approved" : c.approvedByAdmin === "accepted" ? "admin_approved" : "pending",
          }
        : null,
    };
  });
  rows.sort((a, b) => (a.date === b.date ? String(a.name).localeCompare(String(b.name)) : a.date < b.date ? 1 : -1));

  const totals = { ...emptyTotals };
  const peopleSeen = new Set<number>();
  for (const r of rows) {
    peopleSeen.add(r.userId);
    totals.days++;
    if (r.isFinal) {
      totals.distanceKm += r.distanceKm || 0;
      totals.allowance += r.allowance || 0;
    }
    if (r.isHeld) { totals.heldDays++; totals.heldAllowance += r.heldAllowance || 0; }
    if (r.status === "not_calculated") totals.notCalculatedDays++;
    if (r.status === TRAVEL_STATUS.FAILED) totals.failedDays++;
    if (r.openMeetings > 0) totals.openMeetingDays++;
  }
  totals.people = peopleSeen.size;
  totals.distanceKm = Number(totals.distanceKm.toFixed(1));
  totals.allowance = Number(totals.allowance.toFixed(2));
  totals.heldAllowance = Number(totals.heldAllowance.toFixed(2));
  totals.needsAttention = rows.filter(
    (r) => r.isHeld || r.status === "not_calculated" || r.status === TRAVEL_STATUS.FAILED || r.openMeetings > 0
  ).length;

  return { from, to, rows, totals };
};

// Recalculate travel for days that were never calculated (or failed), using
// only the locations already saved. Final days (calculated / no meetings /
// decided) are never touched, so a locked rate or paid allowance can't
// change. Admin/owner only (route); every change is logged.
export const recalculateTeamTravel = async (
  actorId: number,
  callerCompanyId: number | null,
  body: { userId?: number; date?: string; from?: string; to?: string }
) => {
  const from = String(body.from || body.date || "");
  const to = String(body.to || body.date || "");
  assertTravelRange(from, to);
  const today = getISTDateString();
  if (to >= today) {
    // Today's open sessions finish at punch-out; recalculating them early
    // would lock a half day.
    if (from >= today) throw new ServiceError("Today isn't over yet — travel is calculated at punch-out");
  }
  const teamIds = await travelTeamIds(actorId, callerCompanyId);
  let ids = teamIds;
  if (body.userId != null) {
    const uid = Number(body.userId);
    if (!teamIds.includes(uid)) throw new ServiceError("This person is not on your team, or belongs to another company", 403);
    ids = [uid];
  }
  if (ids.length === 0) return { checked: 0, recalculated: 0, byStatus: {}, skippedFinal: 0, limited: false };

  const sessions: any[] = await Attendance.findAll({
    where: {
      employee_id: { [Op.in]: ids },
      date: { [Op.between]: [from, to < today ? to : addDaysISO(today, -1)] },
      punch_in: { [Op.ne]: null },
      // Closed days: punched out, or closed without a punch-out.
      [Op.or]: [{ punch_out: { [Op.ne]: null } }, { status: { [Op.notIn]: OPEN_SESSION_STATUSES } }],
    },
    order: [["id", "ASC"]],
  });
  const latest = new Map<string, any>();
  for (const s of sessions) latest.set(`${s.employee_id}|${dateOnly(s.date)}`, s);

  const candidates = [...latest.values()].filter(
    (s) => !s.distanceCalculationStatus || RECALCULABLE_STATUSES.has(s.distanceCalculationStatus)
  );
  const skippedFinal = latest.size - candidates.length;
  const batch = candidates.slice(0, TRAVEL_RECALC_MAX_ROWS);
  const byStatus: Record<string, number> = {};

  for (const row of batch) {
    const before = {
      status: row.distanceCalculationStatus ?? null,
      km: row.totalTravelDistanceKm ?? null,
      allowance: row.vehicleAllowance ?? null,
    };
    try {
      await applyTravelSummaryOnPunchOut(row, Number(row.employee_id), dateOnly(row.date), callerCompanyId != null ? { id: callerCompanyId } : null);
      await row.save({ fields: [...TRAVEL_FIELDS] });
      const after = { status: row.distanceCalculationStatus, km: row.totalTravelDistanceKm ?? null, allowance: row.vehicleAllowance ?? null };
      byStatus[after.status] = (byStatus[after.status] || 0) + 1;
      AttendanceSecurity.logSecurityEvent({
        userId: Number(row.employee_id),
        companyId: callerCompanyId,
        actorId,
        eventType: "TRAVEL_RECALCULATED",
        attendanceId: row.id,
        message: `Travel recalculated for ${dateOnly(row.date)}`,
        metadata: { date: dateOnly(row.date), before, after },
      });
    } catch (err) {
      byStatus.error = (byStatus.error || 0) + 1;
      console.error(`recalculateTeamTravel: attendance ${row.id} failed:`, err);
    }
  }

  return {
    checked: latest.size,
    recalculated: batch.length,
    byStatus,
    skippedFinal,
    limited: candidates.length > batch.length,
  };
};

const addDaysISO = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// Approve or reject the allowance held on a "partial" day (forgotten
// punch-out / no punch-out location). Approve pays the measured km at the
// rate locked for that day; reject sets it to 0. Admin/owner only (route).
export const decideHeldTravelAllowance = async (
  actorId: number,
  callerCompanyId: number | null,
  targetUserId: number,
  date: string,
  body: { action?: string; note?: string }
) => {
  if (!ISO_DAY.test(date)) throw new ServiceError("date must be YYYY-MM-DD");
  const action = String(body.action || "");
  if (action !== "approve" && action !== "reject") throw new ServiceError("action must be 'approve' or 'reject'");
  const teamIds = await travelTeamIds(actorId, callerCompanyId);
  if (!teamIds.includes(targetUserId)) {
    throw new ServiceError("This person is not on your team, or belongs to another company", 403);
  }
  const row: any = await Attendance.findOne({
    where: { employee_id: targetUserId, date, punch_in: { [Op.ne]: null }, [Op.or]: [{ punch_out: { [Op.ne]: null } }, { status: { [Op.notIn]: OPEN_SESSION_STATUSES } }] },
    order: [["id", "DESC"]],
  });
  if (!row) throw new ServiceError("No closed attendance for this day", 404);
  if (row.distanceCalculationStatus !== TRAVEL_STATUS.PARTIAL) {
    throw new ServiceError("This day has no allowance waiting for approval", 409);
  }
  const km = Number(row.totalTravelDistanceKm ?? 0);
  let rate = row.vehicleAllowanceRateApplied != null ? Number(row.vehicleAllowanceRateApplied) : null;
  if (rate == null && callerCompanyId != null) {
    rate = await findEffectiveVehicleAllowanceRateForDate(callerCompanyId, date, targetUserId);
  }
  if (rate == null) throw new ServiceError("No travel rate is set for this day", 409);

  const note = String(body.note || "").trim().slice(0, 500) || null;
  row.vehicleAllowanceRateApplied = rate;
  if (action === "approve") {
    row.vehicleAllowance = Number((km * rate).toFixed(2));
    row.distanceCalculationStatus = TRAVEL_STATUS.PARTIAL_APPROVED;
  } else {
    row.vehicleAllowance = 0;
    row.distanceCalculationStatus = TRAVEL_STATUS.PARTIAL_REJECTED;
  }
  await row.save({ fields: ["vehicleAllowanceRateApplied", "vehicleAllowance", "distanceCalculationStatus"] });

  AttendanceSecurity.logSecurityEvent({
    userId: targetUserId,
    companyId: callerCompanyId,
    actorId,
    eventType: action === "approve" ? "TRAVEL_ALLOWANCE_APPROVED" : "TRAVEL_ALLOWANCE_REJECTED",
    attendanceId: row.id,
    message: note ?? undefined,
    metadata: { date, km, rate, allowance: row.vehicleAllowance },
  });

  return {
    userId: targetUserId,
    date,
    status: row.distanceCalculationStatus,
    distanceKm: km,
    rate,
    allowance: Number(row.vehicleAllowance),
  };
};

// Field Operations → Overview: real counts for the caller's team.
export const getFieldOpsOverview = async (loggedInId: number, callerCompanyId: number | null, days = 30) => {
  const teamIds = await travelTeamIds(loggedInId, callerCompanyId);
  const to = addDaysISO(getISTDateString(), -1);
  const from = addDaysISO(to, -(Math.min(Math.max(days, 1), TRAVEL_RANGE_MAX_DAYS) - 1));
  if (teamIds.length === 0) {
    return { activeStaff: 0, geofenceOn: 0, travel: { from, to, ...(await getTeamTravelLog(loggedInId, callerCompanyId, from, to)).totals } };
  }
  const [staff] = (await sequelize.query(
    `SELECT COUNT(*)::int AS "activeStaff", COUNT(*) FILTER (WHERE "isGeofenceRequired")::int AS "geofenceOn"
       FROM users WHERE id IN (:ids) AND status = 'active' AND role IN ('employee', 'manager')`,
    { replacements: { ids: teamIds }, type: QueryTypes.SELECT }
  )) as any[];
  const log = await getTeamTravelLog(loggedInId, callerCompanyId, from, to);
  return { activeStaff: staff?.activeStaff ?? 0, geofenceOn: staff?.geofenceOn ?? 0, travel: { from, to, ...log.totals } };
};
