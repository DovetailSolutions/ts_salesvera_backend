// Pure rule for POST /api/createmeeting (no DB) — unit-tested in
// tests/unit/meetingStatusRules.test.ts.

/**
 * A meeting created with a check-in time has started: save it as "in", not
 * "scheduled" (the app sometimes sent "scheduled" with a check-in, which left
 * started meetings looking unstarted). Other statuses are kept as sent.
 */
export const statusForNewMeeting = (status: unknown, meetingTimeIn: Date | null): unknown =>
  status === "scheduled" && meetingTimeIn instanceof Date && !isNaN(meetingTimeIn.getTime()) ? "in" : status;
