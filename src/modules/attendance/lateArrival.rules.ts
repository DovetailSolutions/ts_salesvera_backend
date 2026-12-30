import { parseISTTime } from "../shared/dateUtils";

// ============================================================
// The one "late" rule: the day's first check-in is late when it is after
// the shift start (IST wall-clock, 09:30 when no shift) plus the grace
// minutes. Used at punch-in and when an approved regularization replaces the
// punch times, so a corrected day is judged by its corrected check-in.
// ============================================================

export const DEFAULT_OFFICE_START = "09:30:00";

export const isLateArrival = (
  date: string,
  punchIn: Date | string | number,
  shiftStartTime: string | null | undefined,
  graceMinutes: number | null | undefined
): boolean => {
  const at = new Date(punchIn);
  if (Number.isNaN(at.getTime())) return false;
  const start = parseISTTime(date, String(shiftStartTime || DEFAULT_OFFICE_START));
  const limit = new Date(start.getTime() + (Number(graceMinutes) || 0) * 60000);
  return at > limit;
};
