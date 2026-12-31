// Who appears in the team attendance lists.
//
// Deleted ("delete") people never appear. Deactivated ("deActive") people
// can't punch in any more, so they are left out of today's list and the
// summary counts (they were showing as absent). In a month register (and
// its Excel export) a deactivated person still appears for a month in which
// they have attendance, so past months keep their days for payroll.

export const INACTIVE_USER_STATUSES = ["delete", "deActive"];

export const onRoster = (status: string | null | undefined, opts: { hasAttendanceInRange?: boolean } = {}) => {
  if (status === "delete") return false;
  if (status === "deActive") return !!opts.hasAttendanceInRange;
  return true;
};

// The register shows a deactivated person's days from the day they were
// deactivated as "DA", not "A" (they couldn't punch in any more). No
// deactivation date is stored, so the last change to their user row stands
// in for it: the deactivation itself bumped updatedAt, and any later edit
// only moves it later, so a real absence before deactivation is never
// hidden. Returns the IST calendar date ("YYYY-MM-DD"), or null.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export const deactivatedFrom = (status: string | null | undefined, updatedAt: Date | string | null | undefined): string | null => {
  if (status !== "deActive" || !updatedAt) return null;
  const t = new Date(updatedAt).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + IST_OFFSET_MS).toISOString().slice(0, 10);
};
