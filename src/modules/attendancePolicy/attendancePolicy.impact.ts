import { Op } from "sequelize";
import { ServiceError } from "../shared/serviceError";
import { hasCompanyAccess } from "../shared/companyAccess";
import { getISTDateString } from "../shared/dateUtils";
import { getCompanyScopedChildUserIdsFast, dropFellowAdmins } from "../shared/userHierarchy";
import { Attendance, Leave, Shift, User } from "../../config/dbConnection";
import { AttendancePolicy } from "./attendancePolicy.model";
import { validatePolicy } from "./attendancePolicy.config";
import { classifyAttendanceDay, type ClassifierLeave } from "./attendancePolicy.classifier";
import { shiftWindowOn, isInheritRow, type PolicyActor } from "./attendancePolicy.service";

// ============================================================
// Impact preview — "how would these rules have marked our real last 30
// days?". Read-only: runs the team's stored punches through the same
// classifier punch-out uses and compares with the marks already stored.
// Nothing is saved and no stored mark changes.
// ============================================================

const DAYS = 30;
const MAX_PEOPLE = 500;
const MANUAL_PREFIX = "Manual:"; // same marker attendance.service.ts uses
type Label = "P" | "HD" | "S" | "A";

const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dayOf = (v: any) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

// The mark a day has today, read the way the register shows it.
const storedLabel = (rows: any[]): Label | null => {
  const r = rows[rows.length - 1];
  if (r.dayType === "full_day") return "P";
  if (r.dayType === "half_day") return "HD";
  if (r.dayType === "short_leave") return "S";
  if (r.status === "absent") return "A";
  if (r.status === "out") return "P";
  return null;
};

export const previewPolicyImpact = async (actor: PolicyActor, body: any) => {
  if (!["admin", "user", "super_admin"].includes(actor.role)) {
    throw new ServiceError("Only an admin or the company owner can preview the effect on real attendance", 403);
  }
  if (!actor.companyId) throw new ServiceError("No active company is associated with your account", 403);
  const companyId = Number(actor.companyId);
  if (!(await hasCompanyAccess(companyId, Number(actor.userId), actor.role))) {
    throw new ServiceError("You do not have access to this company", 403);
  }
  const { mode, config } = validatePolicy(body?.mode, body?.config);

  const shifts: any[] = await Shift.findAll({ where: { companyId }, attributes: ["id", "shiftName", "startTime", "endTime", "breakMinutes", "workingHours"] });
  const shiftById = new Map(shifts.map((s) => [Number(s.id), s]));
  const scopeShiftId = body?.shiftId ? Number(body.shiftId) : null;
  if (scopeShiftId && !shiftById.has(scopeShiftId)) throw new ServiceError("This shift does not belong to your company", 403);

  const to = addDays(getISTDateString(), -1);
  const from = addDays(to, -(DAYS - 1));

  // Who the rules would apply to: the shift's staff, or — company-wide —
  // everyone whose shift has no rules of its own today.
  const today = getISTDateString();
  const shiftRows: any[] = await AttendancePolicy.findAll({
    where: { companyId, shiftId: { [Op.ne]: null }, effectiveFrom: { [Op.lte]: today } },
    order: [["effectiveFrom", "DESC"], ["id", "DESC"]],
    attributes: ["shiftId", "mode", "config"],
  });
  const ownRules = new Set<number>();
  const seen = new Set<number>();
  for (const r of shiftRows) {
    const sid = Number(r.shiftId);
    if (seen.has(sid)) continue;
    seen.add(sid);
    if (!isInheritRow(r)) ownRules.add(sid);
  }
  const teamIds = await dropFellowAdmins(Number(actor.userId), await getCompanyScopedChildUserIdsFast(Number(actor.userId), companyId));
  const people: any[] = teamIds.length
    ? await User.findAll({ where: { id: teamIds, role: ["employee", "manager"] }, attributes: ["id", "firstName", "lastName", "shiftId"] })
    : [];
  const inScope = people
    .filter((u) => (scopeShiftId ? Number(u.shiftId) === scopeShiftId : !(u.shiftId && ownRules.has(Number(u.shiftId)))))
    .slice(0, MAX_PEOPLE);
  const ids = inScope.map((u) => Number(u.id));
  const empty = { from, to, people: inScope.length, days: 0, before: { P: 0, HD: 0, S: 0, A: 0 }, after: { P: 0, HD: 0, S: 0, A: 0 }, changed: 0, keptManual: 0, examples: [] as any[] };
  if (!ids.length) return empty;

  const [rows, leaves, priorLate]: [any[], any[], any[]] = await Promise.all([
    Attendance.findAll({
      where: { employee_id: ids, date: { [Op.between]: [from, to] }, punch_in: { [Op.ne]: null } },
      attributes: ["id", "employee_id", "date", "punch_in", "punch_out", "status", "dayType", "statusReason", "attendanceSource", "autoPunchedOut", "late"],
      order: [["employee_id", "ASC"], ["date", "ASC"], ["punch_in", "ASC"]],
    }),
    Leave.findAll({
      where: { employee_id: ids, status: "approved", from_date: { [Op.lte]: to }, to_date: { [Op.gte]: from } },
      attributes: ["employee_id", "leave_type", "leaveSession", "durationMinutes", "from_date", "to_date"],
    }),
    // Late days earlier in the window's first month (for the late-count rule).
    from.slice(8) === "01"
      ? Promise.resolve([])
      : Attendance.findAll({
          where: { employee_id: ids, late: true, date: { [Op.gte]: `${from.slice(0, 7)}-01`, [Op.lt]: from } },
          attributes: ["employee_id", "date"],
        }),
  ]);

  const leaveFor = (uid: number, date: string): ClassifierLeave | null => {
    const l = leaves.find((x) => Number(x.employee_id) === uid && dayOf(x.from_date) <= date && dayOf(x.to_date) >= date);
    if (!l) return null;
    // half_day / short_leave are partial; every other leave type covers the whole day.
    if (l.leave_type === "half_day" || l.leave_type === "short_leave") return { kind: l.leave_type, session: l.leaveSession ?? null, durationMinutes: l.durationMinutes ?? null };
    return { kind: "full_day" };
  };
  const lateBefore = new Map<number, Set<string>>();
  for (const r of priorLate) {
    const k = Number(r.employee_id);
    if (!lateBefore.has(k)) lateBefore.set(k, new Set());
    lateBefore.get(k)!.add(dayOf(r.date));
  }

  const byDay = new Map<string, any[]>();
  for (const r of rows) {
    const key = `${r.employee_id}|${dayOf(r.date)}`;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key)!.push(r);
  }

  const nameOf = new Map(inScope.map((u) => [Number(u.id), [u.firstName, u.lastName].filter(Boolean).join(" ")]));
  const shiftOf = new Map(inScope.map((u) => [Number(u.id), u.shiftId ? shiftById.get(Number(u.shiftId)) : null]));
  const lateCountByMonth = new Map<string, number>(); // `${uid}|${yyyy-mm}`
  const result = { ...empty, examples: [] as any[] };

  for (const [key, dayRows] of byDay) {
    const [uidStr, date] = key.split("|");
    const uid = Number(uidStr);
    // Days set by hand (or by an approved correction) are never re-marked.
    if (dayRows.some((r) => String(r.statusReason || "").startsWith(MANUAL_PREFIX) || r.attendanceSource === "REGULARIZATION")) {
      result.keptManual++;
      continue;
    }
    const before = storedLabel(dayRows);
    const leave = leaveFor(uid, date);
    if (!before || leave?.kind === "full_day") continue; // open session or leave day
    const missedPunchOut = dayRows.some((r) => !r.punch_out && r.status === "absent");
    const closed = dayRows.filter((r) => r.punch_out);
    if (!closed.length && !missedPunchOut) continue;

    const window = shiftWindowOn(shiftOf.get(uid), date);
    const monthKey = `${uid}|${date.slice(0, 7)}`;
    const prior = (lateCountByMonth.get(monthKey) || 0) + (date.slice(0, 7) === from.slice(0, 7) ? lateBefore.get(uid)?.size || 0 : 0);
    const r = classifyAttendanceDay({
      mode, config, shift: window,
      sessions: closed.map((s) => {
        const punchIn = new Date(s.punch_in);
        let punchOut = new Date(s.punch_out);
        if (s.autoPunchedOut && window?.end && punchIn < window.end && punchOut > window.end) punchOut = window.end;
        return { punchIn, punchOut, autoPunchedOut: !!s.autoPunchedOut };
      }),
      leave: leave?.kind === "half_day" || leave?.kind === "short_leave" ? leave : null,
      missedPunchOut,
      priorLateDaysThisMonth: prior,
    });
    if (r.late) lateCountByMonth.set(monthKey, (lateCountByMonth.get(monthKey) || 0) + 1);
    const after = r.label as Label;
    if (after === ("L" as any)) continue;

    result.days++;
    result.before[before]++;
    result.after[after]++;
    if (before !== after) {
      result.changed++;
      if (result.examples.length < 8) {
        result.examples.push({ name: nameOf.get(uid) || `#${uid}`, date, before, after, reason: r.reason });
      }
    }
  }
  return result;
};
