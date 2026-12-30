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
