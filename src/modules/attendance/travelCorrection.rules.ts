// Pure rules for re-working a day's travel after an approved attendance
// correction (regularization). No DB, no clock — unit tested in
// tests/unit/travelCorrectionRules.test.ts.

// Normally only a "failed" (or never calculated) day may be recalculated.
// After a correction the day's times changed, so a "no_meetings" day saved
// at the OLD punch-out (before a meeting was checked out) is re-worked too.
// Paid or decided days (calculated / partial / partial_approved /
// partial_rejected) are never touched — their locked allowance stays.
export const CORRECTION_RECALCULABLE = new Set<string>(["failed", "no_meetings"]);

export const canRecalculateAfterCorrection = (status: string | null | undefined): boolean =>
  !status || CORRECTION_RECALCULABLE.has(status);

// A corrected row keeps the GPS of its ORIGINAL punch-out. If that punch-out
// happened before the last meeting was checked out, the location is where
// the person was earlier in the day — not where the day ended — so the last
// leg (last meeting -> punch-out) can't be measured from it.
export const punchOutGpsPredatesLastMeeting = (
  originalPunchOut: Date | string | null | undefined,
  lastMeetingOut: Date | string | null | undefined
): boolean => {
  if (!originalPunchOut || !lastMeetingOut) return false;
  const gpsAt = new Date(originalPunchOut).getTime();
  const meetingOutAt = new Date(lastMeetingOut).getTime();
  return Number.isFinite(gpsAt) && Number.isFinite(meetingOutAt) && gpsAt < meetingOutAt;
};
