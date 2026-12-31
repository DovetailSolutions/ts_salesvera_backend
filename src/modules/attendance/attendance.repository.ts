import { Op } from "sequelize";
import { sequelize } from "../../config/dbConnection";
import { User, Attendance, Leave, Company, Shift, Branch, CompanyLeave, Holiday } from "../../config/dbConnection";

// ============================================================
// Attendance repository — wraps all direct Sequelize access for this domain.
// Covers both the admin/team-scoped side (getAttendance/markAttendancePresent/
// bulkMarkAttendance/userAttendance/AttendanceBook) and the employee
// self-service side (AttendancePunchIn/AttendancePunchOut/getTodayAttendance/
// AttendanceList).
// ============================================================

export const findTeamAttendanceToday = (params: {
  allUserIds: number[];
  excludeUserId: number;
  todayDateOnly: string;
  limit: number;
  offset: number;
  search?: any;
}) =>
  User.findAndCountAll({
    where: {
      id: { [Op.in]: params.allUserIds, [Op.ne]: params.excludeUserId },
      ...params.search,
    },
    attributes: ["id", "employeeCode", "firstName", "lastName", "email", "phone", "role", "shiftId", "createdAt"],
    include: [
      {
        model: Attendance,
        as: "Attendances",
        where: { date: params.todayDateOnly },
        required: false,
        include: [{ model: CompanyLeave, as: "leaveType", attributes: ["id", "leaveName", "leaveCode"] }],
      },
    ],
    offset: params.offset,
    limit: params.limit,
    order: [["createdAt", "DESC"]],
    distinct: true,
  });

// Team attendance summary counts (present/on-leave today) — the two counts
// this endpoint needs, run in parallel as plain COUNT queries (no rows
// fetched) so the whole thing is two round-trips regardless of team size.
export const countPresentToday = (childIds: number[], todayDateOnly: string) =>
  Attendance.count({
    where: {
      employee_id: { [Op.in]: childIds },
      // "out" = already punched out today (self-service or the nightly
      // auto-punch-out cron) — still present today, just no longer
      // mid-shift. Matches buildDashboardSummary's presentCount definition.
      status: { [Op.in]: ["present", "out"] },
      date: todayDateOnly,
    },
    // One employee with two punch sessions today is still one person present.
    distinct: true,
    col: "employee_id",
  });

export const countOnLeaveToday = (childIds: number[], todayDateOnly: string) =>
  Leave.count({
    where: {
      employee_id: { [Op.in]: childIds },
      status: "approved",
      from_date: { [Op.lte]: todayDateOnly },
      to_date: { [Op.gte]: todayDateOnly },
    } as any,
  });

// Who the two counts above count — the ids behind them, for the attendance
// list's Present / On Leave / Absent card filters (same conditions).
export const findPresentTodayIds = async (childIds: number[], todayDateOnly: string): Promise<number[]> => {
  const rows = await Attendance.findAll({
    attributes: ["employee_id"],
    where: { employee_id: { [Op.in]: childIds }, status: { [Op.in]: ["present", "out"] }, date: todayDateOnly },
    raw: true,
  });
  return [...new Set(rows.map((r: any) => Number(r.employee_id)))];
};

export const findOnLeaveTodayIds = async (childIds: number[], todayDateOnly: string): Promise<number[]> => {
  const rows = await Leave.findAll({
    attributes: ["employee_id"],
    where: {
      employee_id: { [Op.in]: childIds },
      status: "approved",
      from_date: { [Op.lte]: todayDateOnly },
      to_date: { [Op.gte]: todayDateOnly },
    } as any,
    raw: true,
  });
  return [...new Set(rows.map((r: any) => Number(r.employee_id)))];
};

// A day can now hold several punch sessions (one row each) — always the
// LATEST row, so Mark Attendance / punch-in act on the same row the register
// shows instead of an arbitrary one.
export const findAttendanceForDate = (employeeId: number | string, date: string) =>
  Attendance.findOne({ where: { employee_id: employeeId, date }, order: [["id", "DESC"]] });

// Every row (session, leave, admin mark) for one employee+date, oldest first.
export const findAttendanceRowsForDate = (employeeId: number | string, date: string) =>
  Attendance.findAll({ where: { employee_id: employeeId, date }, order: [["id", "ASC"]] });

// Distinct days earlier in `date`'s calendar month that are flagged late —
// the attendance policy's late-count rule counts these.
export const countLateDaysInMonthBefore = (employeeId: number | string, date: string) =>
  Attendance.count({
    where: { employee_id: employeeId, late: true, date: { [Op.gte]: `${date.slice(0, 7)}-01`, [Op.lt]: date } },
    distinct: true,
    col: "date",
  });

export const createAttendanceRecord = (row: any) => Attendance.create(row);

export const findEmployeeAttendancePaginated = (
  employeeId: number,
  limit: number,
  offset: number,
  dateFilter?: any
) =>
  Attendance.findAndCountAll({
    // FIX: dateFilter's meaningful keys are the Sequelize Op.* Symbols
    // (Op.between/Op.gte/Op.lte) — Object.keys() only sees string keys, so
    // this always read as "empty" even when a real date range was built,
    // silently ignoring startDate/endDate on every call and returning the
    // employee's entire history instead of just the requested range.
    where:
      dateFilter && Reflect.ownKeys(dateFilter).length > 0
        ? { employee_id: employeeId, date: dateFilter }
        : { employee_id: employeeId },
    include: [{ model: CompanyLeave, as: "leaveType", attributes: ["id", "leaveName", "leaveCode"] }],
    limit,
    offset,
    order: [["createdAt", "DESC"]],
  });

// Flat attendance rows (one row per day, not the per-employee day-matrix
// attendanceBook uses) for the team attendance Excel export — joined with
// the owning employee so the sheet doesn't need a second round-trip per row.
export const findTeamAttendanceForReport = (params: {
  employeeIds: number[];
  dateFilter?: any;
}) =>
  Attendance.findAll({
    where: {
      employee_id: { [Op.in]: params.employeeIds },
      ...(params.dateFilter && Reflect.ownKeys(params.dateFilter).length > 0
        ? { date: params.dateFilter }
        : {}),
    },
    include: [
      { model: User, as: "user", attributes: ["id", "employeeCode", "firstName", "lastName", "email", "role"] },
      { model: CompanyLeave, as: "leaveType", attributes: ["id", "leaveName", "leaveCode"] },
    ],
    order: [
      ["employee_id", "ASC"],
      ["date", "ASC"],
    ],
  });

export const findCompanyById = (companyId: number) => Company.findByPk(companyId);

// This company's configured leave types — drives the bulk-upload status
// vocabulary dynamically (see BULK_ATTENDANCE_STATUS_MAP in the service)
// instead of a hardcoded, company-agnostic word list.
export const findCompanyLeaveTypesForBulk = (companyId: number) =>
  CompanyLeave.findAll({ where: { companyId }, attributes: ["id", "leaveName", "leaveCode"] });

// Validates a companyLeaveId belongs to the caller's own company before
// letting a single "Mark Attendance" action tag a day with it.
export const findCompanyLeaveById = (id: number, companyId: number) =>
  CompanyLeave.findOne({ where: { id, companyId } });

export const findAttendanceRowsForBulk = (employeeIds: number[], dates: string[]) =>
  Attendance.findAll({
    where: {
      employee_id: { [Op.in]: employeeIds },
      date: { [Op.in]: dates },
    },
  });

// Returns the created rows (with ids) so the caller can follow up on them.
export const saveBulkAttendance = (toUpdate: any[], toCreate: any[]) =>
  sequelize.transaction(async (t) => {
    await Promise.all(toUpdate.map((row) => row.save({ transaction: t })));
    if (toCreate.length > 0) {
      return Attendance.bulkCreate(toCreate as any, { transaction: t });
    }
    return [] as any[];
  });

export const findUsersWithAttendanceForMonth = (params: {
  childIds: number[];
  search: any;
  startDate: Date;
  endDate: Date;
  limit: number;
  offset: number;
}) =>
  User.findAndCountAll({
    where: {
      id: { [Op.in]: params.childIds },
      ...params.search,
    },
    attributes: ["id", "employeeCode", "firstName", "lastName", "role", "email", "dob", "profile", "status", "updatedAt"],
    include: [
      {
        model: Attendance,
        as: "Attendances",
        where: { date: { [Op.between]: [params.startDate, params.endDate] } },
        required: false,
        include: [{ model: CompanyLeave, as: "leaveType", attributes: ["id", "leaveName", "leaveCode"] }],
      },
    ],
    offset: params.offset,
    limit: params.limit,
    order: [["firstName", "ASC"]],
    distinct: true,
  });

// ---- Self-service (punch in/out, today, list) ----

export const findEmployeeById = (employeeId: number) =>
  User.findByPk(employeeId, { attributes: ["id", "firstName", "shiftId", "branchId"] });

export const findShiftById = (shiftId: number) => Shift.findByPk(shiftId);
export const findBranchById = (branchId: number) => Branch.findByPk(branchId);

// Whole-team employeeCode -> id lookup — used once, up front, to resolve
// the bulk sheet's "Employee ID" column (which now holds the human-facing
// EMP00001-style code, not the raw internal id) before any row processing.
export const findTeamEmployeeCodes = (userIds: number[]) =>
  User.findAll({ where: { id: { [Op.in]: userIds } }, attributes: ["id", "employeeCode"] });

// Batch variants — used by bulkMarkAttendance so a whole sheet's worth of
// employees/shifts resolves in 2 queries instead of one per row.
export const findUsersShiftInfo = (employeeIds: number[]) =>
  User.findAll({ where: { id: { [Op.in]: employeeIds } }, attributes: ["id", "firstName", "shiftId"] });

export const findShiftsByIds = (shiftIds: number[]) =>
  Shift.findAll({
    where: { id: { [Op.in]: shiftIds } },
    attributes: ["id", "shiftName", "startTime", "endTime", "workingHours", "fullDayHours", "halfDayAfter"],
  });

// FIX: previously had no date filter at all, so a stale "present" row left
// over from a day the auto punch-out cron didn't run (server downtime, etc.)
// would permanently block that employee from ever punching in again on any
// later day, with a confusing "already punched-in" error pointing at a
// session they can't see or close from today. Scoping to `date` means a
// stale past-day session no longer blocks today's punch-in at all — it's
// left for the cron/an admin correction to close out separately.
export const findActivePunchSession = (employeeId: number | string, date: string) =>
  Attendance.findOne({ where: { employee_id: employeeId, status: "present", date } });

// FIX: previously had no date filter when no explicit AttendanceId was
// given, so `order: [["id","DESC"]]` could close out whichever "present"
// row happened to have the highest id — a stale unclosed session from a
// day the auto punch-out cron missed, not necessarily today's — silently
// punching out the wrong day while today's own session stayed open.
// Scoping to `date` (when no explicit id override is given) guarantees a
// plain punch-out always closes today's own session.
export const findActivePunchSessionById = (employeeId: number | string, date: string, attendanceId?: any) =>
  Attendance.findOne({
    where: attendanceId
      ? { employee_id: employeeId, status: "present", id: attendanceId }
      : { employee_id: employeeId, status: "present", date },
    order: [["id", "DESC"]],
  });

export const findLatestAttendanceForDate = (employeeId: number | string, date: string) =>
  Attendance.findOne({
    where: { employee_id: employeeId, date },
    order: [["id", "DESC"]],
  });

// Company holidays overlapping a date range, for the employee's own branch.
// `holidayDate` is a DATEONLY column, so the range is compared against plain
// "YYYY-MM-DD" strings (never Date instants — see the note in
// middlewear/comman.ts's withuserlogin about Sequelize stringifying a Date
// for a DATEONLY column in the server's OS timezone).
// Scoped by companyId only — deliberately NOT by branch in SQL. Holidays are
// stored one row per selected branch (see holiday.service.ts's createHolidays),
// but those branchIds are not reliable: company 48's live rows, for instance,
// point at branch 44/45, which no longer exist in `branches` at all, so an
// employee of that company (branch 28) matched nothing and got an empty
// calendar. The caller's branch is applied as a *preference* when picking
// between duplicate rows for the same day, not as a filter that can hide a
// company-wide holiday outright — see getHolidaysForAttendanceMonth.
export const findCompanyHolidaysInRange = (params: {
  companyId: number;
  startDate: string;
  endDate: string;
}) =>
  Holiday.findAll({
    where: {
      companyId: params.companyId,
      holidayDate: { [Op.between]: [params.startDate, params.endDate] },
    },
    attributes: ["id", "holidayName", "holidayDate", "holidayType", "description", "branchId"],
    order: [["holidayDate", "ASC"]],
  });
