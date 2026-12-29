import { Op } from "sequelize";
import { ServiceError } from "../shared/serviceError";
import { hasCompanyAccess } from "../shared/companyAccess";
import { getISTDateString, parseISTTime, formatISTTime } from "../shared/dateUtils";
import { Shift, CompanyLeave, Company, User } from "../../config/dbConnection";
import * as AttendanceSecurity from "../attendanceSecurity/attendanceSecurity.service";
import { getCompanyScopedChildUserIdsFast, dropFellowAdmins } from "../shared/userHierarchy";
import { AttendancePolicy } from "./attendancePolicy.model";
import { DEFAULT_POLICY_CONFIG, validatePolicy, isFlexibleTiming, AttendanceMode, AttendancePolicyConfig } from "./attendancePolicy.config";
import { classifyAttendanceDay, ClassifierShift } from "./attendancePolicy.classifier";

// ============================================================
// Attendance policy management (admin) + resolution (attendance flows).
// Every read/write is scoped to the caller's own company, re-verified with
// hasCompanyAccess — one company's policy can never be read or changed by,
// or applied to, another company.
// ============================================================

export interface PolicyActor {
  userId: number;
  role: string;
  companyId: number | null;
}

export interface ResolvedPolicy {
  id: number;
  mode: AttendanceMode;
  config: AttendancePolicyConfig;
  shiftId: number | null;
  effectiveFrom: string;
}

const WRITE_ROLES = ["admin", "user", "super_admin"]; // admin, company owner
// Managers can view the rules in force for their company (read-only, never
// save / cancel); employees see their own rules through getMyPolicySummary.
const READ_ROLES = [...WRITE_ROLES, "manager"];

// A shift-level row marked this way means "from this date the shift follows
// the company-wide policy again" — appended like any other version, so the
// history of which rule applied when is kept (no row is ever edited). The
// table only allows mode strict/flexible (CHECK constraint, migration 0035),
// so the marker lives in the JSONB config; the API shows it as mode "inherit".
export const INHERIT_MODE = "inherit";
export const isInheritRow = (row: any): boolean => row?.mode === INHERIT_MODE || row?.config?.inheritsCompany === true;

const requireCompany = async (actor: PolicyActor, write: boolean): Promise<number> => {
  const allowed = write ? WRITE_ROLES : READ_ROLES;
  if (!allowed.includes(actor.role)) {
    throw new ServiceError(write ? "Only an admin or the company owner can change attendance policies" : "You cannot view attendance policies", 403);
  }
  if (!actor.companyId) throw new ServiceError("No active company is associated with your account", 403);
  const companyId = Number(actor.companyId);
  if (!(await hasCompanyAccess(companyId, Number(actor.userId), actor.role))) {
    throw new ServiceError("You do not have access to this company", 403);
  }
  return companyId;
};

const toResolved = (row: any): ResolvedPolicy => ({
  id: row.id,
  mode: row.mode,
  // Stored configs are merged over the defaults so a field added in a later
  // release still has a value for older saved versions.
  config: validatePolicy(row.mode, { ...DEFAULT_POLICY_CONFIG, ...(row.config || {}) }).config,
  shiftId: row.shiftId ?? null,
  effectiveFrom: String(row.effectiveFrom).slice(0, 10),
});

// The policy that applies to one employee's attendance on `date`: the newest
// version effective on/before that date for their shift, else the newest
// company-wide one. null = no policy saved → callers keep the legacy rules.
export const resolvePolicy = async (
  companyId: number | null | undefined,
  shiftId: number | null | undefined,
  date: string
): Promise<ResolvedPolicy | null> => {
  if (!companyId) return null;
  const order: any = [["effectiveFrom", "DESC"], ["id", "DESC"]];
  if (shiftId) {
    const forShift = await AttendancePolicy.findOne({
      where: { companyId, shiftId, effectiveFrom: { [Op.lte]: date } },
      order,
    });
    if (forShift && !isInheritRow(forShift)) return toResolved(forShift);
  }
  const companyWide = await AttendancePolicy.findOne({
    where: { companyId, shiftId: null, effectiveFrom: { [Op.lte]: date } },
    order,
  });
  return companyWide ? toResolved(companyWide) : null;
};

// Shift window on a given IST date, rolling the end to the next day for a
// night shift — the same construction attendance.service.ts uses.
export const shiftWindowOn = (shift: any, dateStr: string): ClassifierShift | null => {
  if (!shift?.startTime || !shift?.endTime) return null;
  const start = parseISTTime(dateStr, String(shift.startTime));
  let end = parseISTTime(dateStr, String(shift.endTime));
  if (end <= start) end = new Date(end.getTime() + 24 * 60 * 60 * 1000);
  return { start, end, breakMinutes: shift.breakMinutes ?? null, workingHours: shift.workingHours ?? null };
};

const assertShiftInCompany = async (shiftId: unknown, companyId: number): Promise<number | null> => {
  if (shiftId === null || shiftId === undefined || shiftId === "") return null;
  const id = Number(shiftId);
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError("The selected shift is invalid");
  const shift: any = await Shift.findByPk(id, { attributes: ["id", "companyId"] });
  if (!shift || Number(shift.companyId) !== companyId) {
    throw new ServiceError("This shift does not belong to your company", 403);
  }
  return id;
};

const isDateOnly = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(`${s}T00:00:00Z`).getTime());

// ── Admin API ────────────────────────────────────────────────────────────

export const getPolicies = async (actor: PolicyActor) => {
  const companyId = await requireCompany(actor, false);
  const today = getISTDateString();
  const rows: any[] = await AttendancePolicy.findAll({
    where: { companyId },
    order: [["effectiveFrom", "DESC"], ["id", "DESC"]],
    limit: 200,
  });
  const shifts: any[] = await Shift.findAll({
    where: { companyId },
    attributes: ["id", "shiftName", "startTime", "endTime", "breakMinutes", "workingHours", "fullDayHours", "halfDayAfter"],
    order: [["shiftName", "ASC"]],
  });
  const company: any = await Company.findByPk(companyId, { attributes: ["id", "lateMarkAfter", "autoHalfDayAfter", "overtimeAllowed"] });

  // Currently effective version per scope (company-wide + each shift) and
  // any not-yet-effective (scheduled) versions.
  const effective: Record<string, any> = {};
  for (const r of rows) {
    const key = r.shiftId == null ? "company" : String(r.shiftId);
    if (String(r.effectiveFrom) <= today && !effective[key]) effective[key] = r;
  }

  // The comp-off rule credits the company's "Comp Off" leave type (created
  // from company settings → Leave Types → "Comp Off Days Allowed Per Year");
  // the page warns while it's missing. Same name rule as modules/compOff.
  const leaveTypes: any[] = await CompanyLeave.findAll({ where: { companyId }, attributes: ["leaveName"] });
  const compOffLeaveTypeExists = leaveTypes.some((t) => String(t.leaveName || "").trim().toLowerCase() === "comp off");

  // Who saved each version (names only).
  const creatorIds = [...new Set<number>(rows.map((r) => Number(r.createdBy)).filter((id: number) => Number.isFinite(id) && id > 0))];
  const creators: any[] = creatorIds.length ? await User.findAll({ where: { id: creatorIds }, attributes: ["id", "firstName", "lastName", "email"] }) : [];
  const nameById = new Map(creators.map((u) => [Number(u.id), [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email]));

  // "What changed": each version against the one before it in the same scope.
  const prevInScope = new Map<number, any>();
  const chronological = [...rows].sort((a, b) => (String(a.effectiveFrom) === String(b.effectiveFrom) ? a.id - b.id : String(a.effectiveFrom) < String(b.effectiveFrom) ? -1 : 1));
  const lastByScope: Record<string, any> = {};
  for (const r of chronological) {
    const key = r.shiftId == null ? "company" : String(r.shiftId);
    if (lastByScope[key]) prevInScope.set(r.id, lastByScope[key]);
    lastByScope[key] = r;
  }

  const publicRow = (r: any) => {
    const key = r.shiftId == null ? "company" : String(r.shiftId);
    const inherit = isInheritRow(r);
    const prev = prevInScope.get(r.id);
    return {
      ...(inherit
        ? { id: r.id, mode: INHERIT_MODE, config: null, shiftId: r.shiftId ?? null, effectiveFrom: String(r.effectiveFrom).slice(0, 10) }
        : toResolved(r)),
      createdBy: r.createdBy,
      createdByName: r.createdBy != null ? nameById.get(Number(r.createdBy)) ?? null : null,
      createdAt: r.createdAt,
      changes: prev ? describeChanges(asVersion(prev), asVersion(r)) : null,
      status: String(r.effectiveFrom) > today ? "scheduled" : effective[key]?.id === r.id ? "active" : "superseded",
    };
  };

  // Staff per shift (team members of this company), for "this change
  // affects N staff" in the save confirmation.
  const staffIds = await dropFellowAdmins(Number(actor.userId), await getCompanyScopedChildUserIdsFast(Number(actor.userId), companyId)).catch(() => [] as number[]);
  const staff: any[] = staffIds.length
    ? await User.findAll({ where: { id: staffIds, role: ["employee", "manager"] }, attributes: ["id", "shiftId"] })
    : [];
  const staffByShift: Record<string, number> = { none: 0 };
  for (const u of staff) {
    const k = u.shiftId != null ? String(u.shiftId) : "none";
    staffByShift[k] = (staffByShift[k] || 0) + 1;
  }

  return {
    defaults: DEFAULT_POLICY_CONFIG,
    canEdit: WRITE_ROLES.includes(actor.role),
    compOffLeaveTypeExists,
    shifts,
    staffTotal: staff.length,
    staffByShift,
    // The rules attendance really follows while no policy is saved (the
    // same functions punch-out uses — see attendance.service.ts).
    legacy: {
      lateGraceMinutes: Number(company?.lateMarkAfter) || 0,
      autoHalfDayAfterMinutes: Number(company?.autoHalfDayAfter) || null,
      overtimeAllowed: !!company?.overtimeAllowed,
      missedPunchOut: "Punched out automatically at 11:59 PM; only the time inside the shift counts",
      shifts: shifts.map((s) => {
        const full = Number(s.fullDayHours) > 0 ? Number(s.fullDayHours) : 8;
        const half = Number(s.halfDayAfter) > 0 ? Number(s.halfDayAfter) : Number(company?.autoHalfDayAfter) > 0 ? Number(company.autoHalfDayAfter) / 60 : full / 2;
        return { shiftId: s.id, fullDayHours: full, halfDayHours: Math.round(half * 100) / 100, shortBelowHours: Math.min(3, Math.round(half * 100) / 100) };
      }),
      noShift: (() => {
        const half = Number(company?.autoHalfDayAfter) > 0 ? Number(company.autoHalfDayAfter) / 60 : 4;
        return { fullDayHours: 8, halfDayHours: Math.round(half * 100) / 100, shortBelowHours: Math.min(3, Math.round(half * 100) / 100) };
      })(),
    },
    effective: Object.fromEntries(
      Object.entries(effective).filter(([, r]) => !isInheritRow(r)).map(([k, r]) => [k, toResolved(r)])
    ),
    history: rows.map(publicRow),
  };
};

export const savePolicy = async (actor: PolicyActor, body: any) => {
  const companyId = await requireCompany(actor, true);
  const shiftId = await assertShiftInCompany(body?.shiftId, companyId);
  const { mode, config } = validatePolicy(body?.mode, body?.config);

  const today = getISTDateString();
  const effectiveFrom = body?.effectiveFrom ?? today;
  if (!isDateOnly(effectiveFrom)) throw new ServiceError("Effective from must be a valid date (YYYY-MM-DD)");
  // A new rule may start today or later — never in the past, so saving a
  // policy can't be used to re-label attendance that already happened.
  if (effectiveFrom < today) throw new ServiceError("Effective from date cannot be in the past");

  const previous = await resolvePolicy(companyId, shiftId, effectiveFrom);
  const row = await AttendancePolicy.create({
    companyId,
    shiftId,
    mode,
    effectiveFrom,
    config,
    createdBy: Number(actor.userId),
  });
  logPolicyEvent(actor, companyId, "ATTENDANCE_POLICY_SAVED", `Attendance policy saved for ${shiftId ? `shift #${shiftId}` : "the whole company"} from ${effectiveFrom}`, {
    policyId: row.id, shiftId, effectiveFrom, mode,
    changes: previous ? describeChanges(previous, { mode, config }) : null,
  });
  return toResolved(row);
};

// ── Cancel / follow company ─────────────────────────────────────────────

// A version that hasn't started yet never applied to any attendance, so
// cancelling it removes the row; the audit log keeps a full copy of it.
export const cancelScheduledPolicy = async (actor: PolicyActor, policyId: unknown) => {
  const companyId = await requireCompany(actor, true);
  const id = Number(policyId);
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError("Choose a policy version to cancel");
  const row: any = await AttendancePolicy.findOne({ where: { id, companyId } });
  if (!row) throw new ServiceError("This policy version was not found", 404);
  const today = getISTDateString();
  if (String(row.effectiveFrom) <= today) {
    throw new ServiceError("Only a version that hasn't started yet can be cancelled. Save a new version to change the rules from a date.", 409);
  }
  const snapshot = { id: row.id, shiftId: row.shiftId ?? null, mode: isInheritRow(row) ? INHERIT_MODE : row.mode, effectiveFrom: String(row.effectiveFrom).slice(0, 10), config: row.config, createdBy: row.createdBy };
  await row.destroy();
  logPolicyEvent(actor, companyId, "ATTENDANCE_POLICY_CANCELLED", `Scheduled attendance policy (from ${snapshot.effectiveFrom}) cancelled`, { cancelled: snapshot });
  return { cancelled: snapshot.id };
};

// From `effectiveFrom`, the shift stops having its own rules and follows the
// company-wide policy again. Saved as a new version (mode "inherit").
export const followCompanyPolicy = async (actor: PolicyActor, body: any) => {
  const companyId = await requireCompany(actor, true);
  const shiftId = await assertShiftInCompany(body?.shiftId, companyId);
  if (!shiftId) throw new ServiceError("Choose the shift that should follow the company-wide policy");
  const today = getISTDateString();
  const effectiveFrom = body?.effectiveFrom ?? today;
  if (!isDateOnly(effectiveFrom)) throw new ServiceError("Effective from must be a valid date (YYYY-MM-DD)");
  if (effectiveFrom < today) throw new ServiceError("Effective from date cannot be in the past");
  const latest: any = await AttendancePolicy.findOne({
    where: { companyId, shiftId, effectiveFrom: { [Op.lte]: effectiveFrom } },
    order: [["effectiveFrom", "DESC"], ["id", "DESC"]],
  });
  if (!latest || isInheritRow(latest)) {
    throw new ServiceError("This shift already follows the company-wide policy on that date", 409);
  }
  const row = await AttendancePolicy.create({ companyId, shiftId, mode: "flexible", effectiveFrom, config: { inheritsCompany: true }, createdBy: Number(actor.userId) });
  logPolicyEvent(actor, companyId, "ATTENDANCE_POLICY_FOLLOWS_COMPANY", `Shift #${shiftId} follows the company-wide policy from ${effectiveFrom}`, {
    policyId: row.id, shiftId, effectiveFrom, replacedPolicyId: latest.id,
  });
  return { id: row.id, shiftId, effectiveFrom };
};

// A stored row as { mode, config } for comparing versions.
const asVersion = (row: any) => (isInheritRow(row) ? { mode: INHERIT_MODE, config: null } : { mode: row.mode, config: row.config });

const logPolicyEvent = (actor: PolicyActor, companyId: number, eventType: string, message: string, metadata: Record<string, any>) =>
  AttendanceSecurity.logSecurityEvent({ userId: Number(actor.userId), actorId: Number(actor.userId), companyId, eventType, message, metadata });

// Plain-language list of settings that differ between two versions.
const LABELS: Record<string, string> = {
  mode: "Attendance mode", fullDayHours: "Full day hours", halfDayHours: "Half day hours", shortDayHours: "Short day hours",
  deductBreak: "Don't count break time", breakMinutesOverride: "Break time to subtract", lateGraceMinutes: "Late coming grace",
  earlyDepartureGraceMinutes: "Early leaving grace", flexibleTiming: "Flexible timing", "lateCount.enabled": "Half day after repeated late coming",
  "lateCount.every": "Late days per half day", "compOff.enabled": "Comp-off", "strict.countOnlyShiftHours": "Count only hours inside the shift",
  "strict.lateBeyondMarksHalfDay.enabled": "Half day if very late", "strict.lateBeyondMarksHalfDay.minutes": "Very late limit",
  "strict.earlyDepartureBeyondMarksHalfDay.enabled": "Half day if leaving very early", "strict.earlyDepartureBeyondMarksHalfDay.minutes": "Very early limit",
  "punchIn.restrictToWindow": "Punch-in only near shift start", "punchIn.earlyMinutes": "Earliest punch-in", "punchIn.lateMinutes": "Latest punch-in",
  "punchOut.beforeShiftEnd": "Punch-out before shift ends", "overtime.enabled": "Track overtime", "overtime.minimumMinutes": "Minimum overtime",
  "missedPunchOut.action": "Forgot to punch out", "missedPunchOut.autoPunchOutAt": "Automatic punch-out time",
  manualCorrectionRequiresReason: "Reason needed to edit attendance", "leave.halfDayAllowed": "Half-day leave",
  "leave.shortLeaveAllowed": "Short leave", "leave.shortLeaveMaxMinutes": "Longest short leave", "leave.shortLeaveMaxPerMonth": "Short leaves per month",
  "leave.shortLeaveCountsAsWorked": "Short leave counts as worked time", "leave.allowRequestAfterShiftStart": "Same-day requests after shift start",
  "leave.sandwich": "Weekly offs & holidays during leave",
};
const flatten = (o: any, prefix = ""): Record<string, any> =>
  Object.entries(o || {}).reduce((acc: Record<string, any>, [k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(acc, flatten(v, key));
    else acc[key] = v;
    return acc;
  }, {});
export const describeChanges = (prev: any, next: any): { field: string; label: string; from: any; to: any }[] => {
  if (prev?.mode === INHERIT_MODE || next?.mode === INHERIT_MODE) {
    return prev?.mode === next?.mode ? [] : [{ field: "mode", label: "Rules", from: prev?.mode === INHERIT_MODE ? "Company-wide" : "Own rules", to: next?.mode === INHERIT_MODE ? "Company-wide" : "Own rules" }];
  }
  const a = { mode: prev?.mode, ...flatten({ ...DEFAULT_POLICY_CONFIG, ...(prev?.config || {}) }) };
  const b = { mode: next?.mode, ...flatten({ ...DEFAULT_POLICY_CONFIG, ...(next?.config || {}) }) };
  return Object.keys(b)
    .filter((k) => JSON.stringify(a[k as keyof typeof a]) !== JSON.stringify(b[k as keyof typeof b]))
    .map((k) => ({ field: k, label: LABELS[k] || k, from: (a as any)[k] ?? null, to: (b as any)[k] ?? null }));
};

// Representative outcomes for the admin preview, run through the SAME
// classifier attendance uses — nothing is saved.
export const previewPolicy = async (actor: PolicyActor, body: any) => {
  const companyId = await requireCompany(actor, false);
  const { mode, config } = validatePolicy(body?.mode, body?.config);

  let shiftRow: any = null;
  if (body?.shiftId) {
    const id = await assertShiftInCompany(body.shiftId, companyId);
    shiftRow = await Shift.findByPk(id!);
  }
  const shiftDef = shiftRow ?? { startTime: "09:30:00", endTime: "18:30:00", breakMinutes: 0, workingHours: config.fullDayHours };
  const date = getISTDateString();
  const shift = shiftWindowOn(shiftDef, date)!;
  const startHHMM = String(shiftDef.startTime).slice(0, 5);
  const endHHMM = String(shiftDef.endTime).slice(0, 5);
  const halfEnd = new Date(shift.start!.getTime() + config.halfDayHours * 3600000 + 60000);
  // FIX: was a fixed 11:30 – 22:00, which on a shift starting after 11:30
  // (e.g. a night shift) was an EARLY arrival labelled "Late". Now always
  // 2 h after this shift's start, staying 3.5 h past its end (the same
  // 11:30 – 22:00 on the 09:30 – 18:30 sample shift).
  const lateIn = new Date(shift.start!.getTime() + 2 * 3600000);
  const lateOut = new Date(shift.end!.getTime() + 3.5 * 3600000);

  const scenario = (title: string, input: any) => ({
    title,
    // Lets the admin page leave out leave examples while its leave settings are hidden.
    involvesLeave: !!input.leave,
    ...classifyAttendanceDay({ mode, config, shift, sessions: [], ...input }),
  });

  return {
    mode,
    shift: { startTime: startHHMM, endTime: endHHMM, isDefault: !shiftRow },
    examples: [
      scenario(`On time ${startHHMM} – ${endHHMM}`, { sessions: [{ punchIn: shift.start, punchOut: shift.end }] }),
      scenario(`${isFlexibleTiming(mode, config) ? "Starts 2 h after shift start" : "Late arrival"}: ${formatISTTime(lateIn)} – ${formatISTTime(lateOut)}`, { sessions: [{ punchIn: lateIn, punchOut: lateOut }] }),
      ...(config.lateCount.enabled && !isFlexibleTiming(mode, config)
        ? [scenario(`Late arrival no. ${config.lateCount.every} this month: ${formatISTTime(lateIn)} – ${formatISTTime(lateOut)}`, {
            sessions: [{ punchIn: lateIn, punchOut: lateOut }],
            priorLateDaysThisMonth: config.lateCount.every - 1,
          })]
        : []),
      scenario(`Half-day hours only: ${startHHMM} – ${formatISTTime(halfEnd)}`, {
        sessions: [{ punchIn: shift.start, punchOut: halfEnd }],
      }),
      scenario("Two sessions with a lunch break", {
        sessions: [
          { punchIn: shift.start, punchOut: new Date(shift.start!.getTime() + 4 * 3600000) },
          { punchIn: new Date(shift.start!.getTime() + 4.75 * 3600000), punchOut: shift.end },
        ],
      }),
      // A system punch-out only ever counts up to the shift end — the same
      // cap applyDayClassification applies to real auto-closed sessions —
      // so with either cut-off the counted time ends at shift end.
      scenario("Missed punch-out", config.missedPunchOut.action === "mark_absent"
        ? { missedPunchOut: true }
        : { sessions: [{ punchIn: shift.start, punchOut: shift.end, autoPunchedOut: true }] }),
      // Only differs from the line above under "mark absent": the completed
      // morning session still counts; the unclosed afternoon one doesn't.
      ...(config.missedPunchOut.action === "mark_absent"
        ? [scenario("Missed punch-out after lunch (morning session completed)", {
            missedPunchOut: true,
            sessions: [{ punchIn: shift.start, punchOut: new Date(shift.start!.getTime() + 4.5 * 3600000) }],
          })]
        : []),
      scenario("Approved first-half leave, works second half", {
        leave: { kind: "half_day", session: "first_half" },
        sessions: [{ punchIn: new Date((shift.start!.getTime() + shift.end!.getTime()) / 2), punchOut: shift.end }],
      }),
      scenario(`Approved ${config.leave.shortLeaveMaxMinutes}-minute evening short leave`, {
        leave: { kind: "short_leave", session: "evening", durationMinutes: config.leave.shortLeaveMaxMinutes },
        sessions: [{ punchIn: shift.start, punchOut: new Date(shift.end!.getTime() - config.leave.shortLeaveMaxMinutes * 60000) }],
      }),
    ],
  };
};

// What an employee sees about their own rules (no admin-only controls).
export const getMyPolicySummary = async (companyId: number | null, shift: any, date: string) => {
  const policy = await resolvePolicy(companyId, shift?.id, date);
  if (!policy) return null;
  const c = policy.config;
  const flexibleTiming = isFlexibleTiming(policy.mode, c);
  return {
    mode: policy.mode,
    effectiveFrom: policy.effectiveFrom,
    fullDayHours: c.fullDayHours,
    halfDayHours: c.halfDayHours,
    shortDayHours: c.shortDayHours,
    flexibleTiming,
    lateGraceMinutes: c.lateGraceMinutes,
    lateCountEvery: c.lateCount.enabled && !flexibleTiming ? c.lateCount.every : null,
    punchInWindow: c.punchIn.restrictToWindow && !flexibleTiming ?{ earlyMinutes: c.punchIn.earlyMinutes, lateMinutes: c.punchIn.lateMinutes } : null,
    missedPunchOut: c.missedPunchOut.action,
    leave: {
      halfDayAllowed: c.leave.halfDayAllowed,
      shortLeaveAllowed: c.leave.shortLeaveAllowed,
      shortLeaveMaxMinutes: c.leave.shortLeaveMaxMinutes,
      shortLeaveMaxPerMonth: c.leave.shortLeaveMaxPerMonth,
      allowRequestAfterShiftStart: c.leave.allowRequestAfterShiftStart,
    },
  };
};
