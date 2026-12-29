import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyAttendanceDay, type ClassifyInput } from "../../src/modules/attendancePolicy/attendancePolicy.classifier";
import { DEFAULT_POLICY_CONFIG, type AttendancePolicyConfig } from "../../src/modules/attendancePolicy/attendancePolicy.config";

// All times are IST on a fixed day; the classifier is pure (no clock, no DB).
const at = (hhmm: string, day = "2026-12-14") => new Date(`${day}T${hhmm}:00+05:30`);
const SHIFT = { start: at("09:30"), end: at("18:30"), breakMinutes: 60, workingHours: 9 };

type Overrides = Partial<Omit<AttendancePolicyConfig, "strict" | "leave">> & {
  strict?: Partial<AttendancePolicyConfig["strict"]>;
  leave?: Partial<AttendancePolicyConfig["leave"]>;
};
const cfg = (o: Overrides = {}): AttendancePolicyConfig => ({
  ...DEFAULT_POLICY_CONFIG,
  ...o,
  strict: { ...DEFAULT_POLICY_CONFIG.strict, ...(o.strict || {}) },
  leave: { ...DEFAULT_POLICY_CONFIG.leave, ...(o.leave || {}) },
} as AttendancePolicyConfig);

const run = (input: Partial<ClassifyInput> & { sessions: ClassifyInput["sessions"] }) =>
  classifyAttendanceDay({ mode: "flexible", config: cfg(), shift: SHIFT, ...input });

const day = (from: string, to: string, extra = {}) => ({ punchIn: at(from), punchOut: at(to), ...extra });

// ── Thresholds (defaults: full 8 h, half 4 h, short 2 h) ─────────────────
test("full / half / short / absent follow the hour thresholds", () => {
  assert.equal(run({ sessions: [day("09:30", "17:30")] }).label, "P"); // 8 h
  assert.equal(run({ sessions: [day("09:30", "17:29")] }).label, "HD"); // just under 8 h
  assert.equal(run({ sessions: [day("09:30", "13:30")] }).label, "HD"); // 4 h
  assert.equal(run({ sessions: [day("09:30", "13:29")] }).label, "S");
  assert.equal(run({ sessions: [day("09:30", "11:30")] }).label, "S"); // 2 h
  assert.equal(run({ sessions: [day("09:30", "11:29")] }).label, "A");
});

test("short and absent days are stored as absent; full and half as out", () => {
  assert.deepEqual(
    [run({ sessions: [day("09:30", "18:30")] }), run({ sessions: [day("09:30", "14:00")] }), run({ sessions: [day("09:30", "12:00")] })].map((r) => [r.status, r.dayType]),
    [["out", "full_day"], ["out", "half_day"], ["absent", "short_leave"]]
  );
});

test("no completed session is absent", () => {
  const r = run({ sessions: [] });
  assert.equal(r.label, "A");
  assert.match(r.reason, /no completed punch session/);
});

// ── Break deduction ───────────────────────────────────────────────────────
test("break deduction uses the shift break, or the override", () => {
  // 8.5 h worked − 60 min shift break = 7.5 h → half day
  assert.equal(run({ config: cfg({ deductBreak: true }), sessions: [day("09:30", "18:00")] }).label, "HD");
  // override 30 min → 8 h → full day
  const r = run({ config: cfg({ deductBreak: true, breakMinutesOverride: 30 }), sessions: [day("09:30", "18:00")] });
  assert.equal(r.label, "P");
  assert.equal(r.breakHours, 0.5);
  // off → no deduction
  assert.equal(run({ sessions: [day("09:30", "18:00")] }).breakHours, 0);
});

// ── Late arrival / early departure ───────────────────────────────────────
test("late is flagged only past the grace time", () => {
  assert.equal(run({ sessions: [day("09:45", "18:30")] }).late, false); // 15 min = grace
  const r = run({ sessions: [day("09:46", "18:30")] });
  assert.equal(r.late, true);
  assert.equal(r.lateMinutes, 16);
  assert.equal(r.label, "P"); // flexible mode: late alone never lowers the day
});

test("early departure is flagged with 'flag', not with 'allow'", () => {
  const flagged = run({ sessions: [day("09:30", "18:00")] }); // 30 min early, grace 15
  assert.equal(flagged.earlyDeparture, true);
  assert.equal(flagged.earlyMinutes, 30);
  const allowed = run({ config: cfg({ punchOut: { beforeShiftEnd: "allow" } }), sessions: [day("09:30", "18:00")] });
  assert.equal(allowed.earlyDeparture, false);
});

test("a system punch-out is never an early departure", () => {
  assert.equal(run({ sessions: [day("09:30", "12:00", { autoPunchedOut: true })] }).earlyDeparture, false);
});

// ── Late-count rule ──────────────────────────────────────────────────────
test("every Nth late arrival in the month caps a full day at half day", () => {
  const config = cfg({ lateCount: { enabled: true, every: 3 } });
  const late = [day("10:00", "19:00")];
  assert.equal(run({ config, sessions: late, priorLateDaysThisMonth: 0 }).label, "P"); // 1st
  assert.equal(run({ config, sessions: late, priorLateDaysThisMonth: 1 }).label, "P"); // 2nd
  const third = run({ config, sessions: late, priorLateDaysThisMonth: 2 });
  assert.equal(third.label, "HD");
  assert.match(third.reason, /late arrival no\. 3/);
  assert.equal(run({ config, sessions: late, priorLateDaysThisMonth: 5 }).label, "HD"); // 6th
  // an on-time day never counts
  assert.equal(run({ config, sessions: [day("09:30", "18:30")], priorLateDaysThisMonth: 2 }).label, "P");
});

// ── Strict mode ──────────────────────────────────────────────────────────
test("strict: very late or very early caps a full day at half day", () => {
  const config = cfg({ strict: { lateBeyondMarksHalfDay: { enabled: true, minutes: 60 }, earlyDepartureBeyondMarksHalfDay: { enabled: true, minutes: 60 } } });
  assert.equal(run({ mode: "strict", config, sessions: [day("10:31", "20:00")] }).label, "HD"); // 61 min late
  assert.equal(run({ mode: "strict", config, sessions: [day("10:30", "20:00")] }).label, "P"); // exactly 60
  assert.equal(run({ mode: "strict", config, sessions: [day("08:00", "17:29")] }).label, "HD"); // 61 min early
  // the same day in flexible mode keeps its full day
  assert.equal(run({ mode: "flexible", config, sessions: [day("10:31", "20:00")] }).label, "P");
});

test("strict: count only in-shift hours", () => {
  const config = cfg({ strict: { countOnlyShiftHours: true } });
  // 07:00–16:00 is 9 h, but only 09:30–16:00 (6.5 h) is inside the shift
  const r = run({ mode: "strict", config, sessions: [day("07:00", "16:00")] });
  assert.equal(r.eligibleHours, 6.5);
  assert.equal(r.label, "HD");
  assert.equal(run({ mode: "flexible", config, sessions: [day("07:00", "16:00")] }).label, "P");
});

// ── Flexible timing ──────────────────────────────────────────────────────
test("flexible timing: no late or early flags, only hours", () => {
  const config = cfg({ flexibleTiming: true });
  const r = run({ config, sessions: [day("13:00", "21:00")] });
  assert.equal(r.late, false);
  assert.equal(r.earlyDeparture, false);
  assert.equal(r.label, "P");
  // ignored in strict mode
  assert.equal(run({ mode: "strict", config, sessions: [day("13:00", "21:00")] }).late, true);
});

// ── Overtime ─────────────────────────────────────────────────────────────
test("overtime counts past the shift's hours, from the minimum", () => {
  const config = cfg({ overtime: { enabled: true, minimumMinutes: 30 } });
  assert.equal(run({ config, sessions: [day("09:30", "18:59")] }).overtimeHours, 0); // 29 min over 9 h
  assert.equal(run({ config, sessions: [day("09:30", "19:30")] }).overtimeHours, 1);
  assert.equal(run({ sessions: [day("09:30", "21:30")] }).overtimeHours, 0); // tracking off
});

// ── Missed punch-out ─────────────────────────────────────────────────────
test("missed punch-out under 'mark absent': absent unless a session was completed", () => {
  const config = cfg({ missedPunchOut: { action: "mark_absent", autoPunchOutAt: "end_of_day" } });
  assert.equal(run({ config, sessions: [], missedPunchOut: true }).label, "A");
  // a completed 4.5 h morning still counts → half day
  const r = run({ config, sessions: [day("09:30", "14:00")], missedPunchOut: true });
  assert.equal(r.label, "HD");
  assert.match(r.reason, /not counted/);
});

test("missed punch-out under 'auto punch-out': the closed session counts", () => {
  const r = run({ sessions: [day("09:30", "18:30", { autoPunchedOut: true })], missedPunchOut: true });
  assert.equal(r.label, "P");
  assert.match(r.reason, /auto punch-out/);
});

// ── Night shift and several sessions ─────────────────────────────────────
test("night shift across midnight", () => {
  const night = { start: at("22:00"), end: at("06:00", "2026-12-15"), breakMinutes: 0, workingHours: 8 };
  const r = classifyAttendanceDay({
    mode: "flexible", config: cfg(), shift: night,
    sessions: [{ punchIn: at("22:05"), punchOut: at("06:00", "2026-12-15") }],
  });
  assert.equal(r.label, "HD"); // 7 h 55 min < 8 h
  assert.equal(r.late, false); // 5 min, inside grace
});

test("two sessions with a lunch break add up", () => {
  const r = run({ sessions: [day("09:30", "13:30"), day("14:15", "18:30")] });
  assert.equal(r.workedHours, 8.25);
  assert.equal(r.label, "P");
});

// ── Leave ────────────────────────────────────────────────────────────────
test("approved full-day leave wins over punches", () => {
  const r = run({ sessions: [day("09:30", "18:30")], leave: { kind: "full_day" } });
  assert.equal(r.label, "L");
  assert.equal(r.status, "leaveApproved");
});

test("first-half leave moves the expected start, so the afternoon isn't late", () => {
  const r = run({ sessions: [day("14:00", "18:30")], leave: { kind: "half_day", session: "first_half" } });
  assert.equal(r.late, false);
  assert.equal(r.label, "HD"); // 4.5 h
});

test("approved short leave counts as worked time when the policy says so", () => {
  const leave = { kind: "short_leave" as const, session: "evening" as const, durationMinutes: 120 };
  const counted = run({ sessions: [day("09:30", "16:30")], leave }); // 7 h + 2 h
  assert.equal(counted.label, "P");
  assert.equal(counted.earlyDeparture, false); // expected end moved back by 2 h
  const notCounted = run({ config: cfg({ leave: { shortLeaveCountsAsWorked: false } }), sessions: [day("09:30", "16:30")], leave });
  assert.equal(notCounted.label, "HD");
});
