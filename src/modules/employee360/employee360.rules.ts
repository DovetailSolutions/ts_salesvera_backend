// ============================================================
// Employee 360 — small pure rules shared by the service and its unit tests.
// No database access here.
// ============================================================

/**
 * Task status as stored is not always the enum value: older rows hold
 * "inreview", "inprogress" or "done". One spelling per status, so the page
 * labels them and the summary counts them the same way.
 */
const TASK_STATUS_ALIASES: Record<string, string> = {
  inreview: "in_review",
  "in-review": "in_review",
  inprogress: "in_progress",
  "in-progress": "in_progress",
  done: "completed",
  complete: "completed",
  "to_do": "todo",
  "to-do": "todo",
};
export const normalizeTaskStatus = (status: unknown): string => {
  const s = String(status ?? "").trim().toLowerCase();
  return TASK_STATUS_ALIASES[s] ?? s;
};
export const OPEN_TASK_STATUSES = ["todo", "in_progress", "in_review"] as const;
/** Every stored spelling of an open task, for the database filter. */
export const OPEN_TASK_STATUS_VALUES = [...OPEN_TASK_STATUSES, "inreview", "in-review", "inprogress", "in-progress", "to_do", "to-do"];
export const isOpenTask = (status: unknown) => (OPEN_TASK_STATUSES as readonly string[]).includes(normalizeTaskStatus(status));
const IST_MS = 5.5 * 60 * 60 * 1000;
/**
 * The IST day (YYYY-MM-DD) of a due date. A "YYYY-MM-DD…" string is taken as
 * written; a Date (the column is a timestamp) is read in IST. FIX: a Date was
 * compared as "Thu Dec 17 …", so no task was ever overdue.
 */
export const istDayOf = (v: unknown): string | null => {
  if (v == null || v === "") return null;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const t = new Date(v as any).getTime();
  return Number.isFinite(t) ? new Date(t + IST_MS).toISOString().slice(0, 10) : null;
};
/** Open and its due day (IST) is before today (IST). */
export const isTaskOverdue = (status: unknown, dueDate: unknown, todayYmd: string) => {
  const due = istDayOf(dueDate);
  return isOpenTask(status) && !!due && due < todayYmd;
};

/** Meeting statuses that mean "booked, not started yet" (the app saves "scheduled"; older rows "pending"). */
export const MEETING_SCHEDULED_STATUSES = ["scheduled", "pending"];
/** A meeting open (or that took) longer than this is flagged — it was most likely never ended. */
export const LONG_MEETING_HOURS = 12;

const ms = (v: unknown) => {
  if (v == null || v === "") return null;
  const t = new Date(v as any).getTime();
  return Number.isFinite(t) ? t : null;
};

/**
 * overdue: booked, not started, and its time has passed.
 * longRunning: started and ended more than LONG_MEETING_HOURS later, or
 * started and still not ended that long after.
 */
export const meetingFlags = (m: { status?: unknown; scheduledTime?: unknown; timeIn?: unknown; timeOut?: unknown }, nowMs: number) => {
  const status = String(m.status ?? "");
  const scheduled = ms(m.scheduledTime);
  const tin = ms(m.timeIn);
  const tout = ms(m.timeOut);
  const overdue = MEETING_SCHEDULED_STATUSES.includes(status) && !tin && scheduled != null && scheduled < nowMs;
  const end = tout ?? (status === "in" ? nowMs : null);
  const hoursOpen = tin != null && end != null ? Math.round(((end - tin) / 3600000) * 100) / 100 : null;
  const longRunning = hoursOpen != null && hoursOpen > LONG_MEETING_HOURS;
  return { overdue, longRunning, hoursOpen };
};

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/**
 * Weekly off days (0 = Sunday … 6 = Saturday) from the company's configured
 * working days — the same rule as the attendance register: Sunday only when
 * none are configured.
 */
export const weekOffDays = (companyWorkingDays: unknown): number[] => {
  const working = Array.isArray(companyWorkingDays) ? companyWorkingDays.map((d) => String(d)) : [];
  if (!working.length) return [0];
  return WEEKDAY_NAMES.map((name, i) => (working.includes(name) ? -1 : i)).filter((i) => i >= 0);
};

/**
 * The holidays that apply to one employee. Holidays are saved one row per
 * branch (the same "Christmas" for Head Office and for each other branch),
 * so: keep company-wide rows (no branch) and the employee's own branch;
 * with no branch on the employee, every branch's holiday counts. One entry
 * per day.
 */
export const holidaysForBranch = (
  rows: { holidayDate: unknown; holidayName?: string | null; branchId?: number | null }[],
  branchId: number | null | undefined
) => {
  const byDate = new Map<string, { date: string; name: string | null }>();
  for (const h of rows) {
    if (branchId != null && h.branchId != null && Number(h.branchId) !== Number(branchId)) continue;
    const date = String(h.holidayDate).slice(0, 10);
    if (!byDate.has(date)) byDate.set(date, { date, name: h.holidayName ?? null });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
};
