// Pure rules for the Manager Dashboard (no DB, no clock) — unit-tested in
// tests/unit/managerDashboardRules.test.ts.

// Same as AttendanceRepo.countPresentToday: "out" = punched out, still present.
export const PRESENT_STATUSES = ["present", "out"];

export type TodayStatus = "present" | "on_leave" | "absent" | "not_marked";

// One person's status today from their attendance rows for today and whether
// an approved leave covers today. Leave wins (approved leave, or a day marked
// leaveApproved); then present; then a day marked absent; else not marked.
export const classifyToday = (
  records: { status: string; late?: boolean | null }[],
  onApprovedLeave: boolean
): { status: TodayStatus; late: boolean; presentIndex: number } => {
  const presentIndex = records.findIndex((r) => PRESENT_STATUSES.includes(r.status));
  if (onApprovedLeave || records.some((r) => r.status === "leaveApproved")) return { status: "on_leave", late: false, presentIndex: -1 };
  if (presentIndex >= 0) return { status: "present", late: !!records[presentIndex].late, presentIndex };
  if (records.some((r) => r.status === "absent")) return { status: "absent", late: false, presentIndex: -1 };
  return { status: "not_marked", late: false, presentIndex: -1 };
};

// The approval queue: oldest request first across every kind, first `n`.
export const oldestFirst = <T extends { createdAt: any }>(items: T[], n: number): T[] =>
  [...items]
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
    .slice(0, Math.max(0, n));
