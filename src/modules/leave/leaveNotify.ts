import { User } from "../../config/dbConnection";
import { CompanyLeave } from "../../app/model/Leave";
import { sendNotification } from "../../config/notificationService";
import { NotificationType } from "../../app/model/Notification";
import { getCompanyAdminIds, getManagersAbove } from "../shared/userHierarchy";

// ============================================================
// Leave notifications (in-app list + socket + push, via sendNotification).
// Sent as type "system" with data.kind — the same way device-change requests
// are — so the web bell and the mobile app show them without changes.
//
//   leave_request    → the employee's manager(s) + the company admins
//                      (and the employee, when someone applied for them)
//   leave_approved   → the employee
//   leave_rejected   → the employee
//   leave_cancelled  → the employee
//   leave_balance    → the employee
//
// Every call is fire-and-forget: a notification problem never fails or
// slows the leave action itself.
// ============================================================

const fullName = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "Someone";

const DATE = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" });
const fmt = (d: any) => DATE.format(new Date(String(d).slice(0, 10) + "T00:00:00+05:30"));

const LEGACY_NAMES: Record<string, string> = {
  casual: "Casual leave", sick: "Sick leave", paid: "Paid leave", unpaid: "Unpaid leave",
  half_day: "Half-day leave", short_leave: "Short leave", comp_off: "Comp off",
};

const leaveLabel = async (leave: any): Promise<string> => {
  if (leave?.companyLeaveId) {
    const t: any = await (CompanyLeave as any).findByPk(leave.companyLeaveId, { attributes: ["leaveName"] }).catch(() => null);
    if (t?.leaveName) return /leave$/i.test(t.leaveName) ? t.leaveName : `${t.leaveName} leave`;
  }
  return LEGACY_NAMES[leave?.leave_type] || "Leave";
};

const dateRange = (leave: any): string => {
  const from = String(leave?.from_date).slice(0, 10);
  const to = String(leave?.to_date).slice(0, 10);
  return from === to ? fmt(from) : `${fmt(from)} – ${fmt(to)}`;
};

const dataOf = (kind: string, leave: any, extra: Record<string, any> = {}) => ({
  kind,
  leaveId: Number(leave?.id),
  employeeId: Number(leave?.employee_id),
  status: String(leave?.status ?? ""),
  fromDate: String(leave?.from_date).slice(0, 10),
  toDate: String(leave?.to_date).slice(0, 10),
  ...extra,
});

const send = (receiverId: number, senderId: number | null, title: string, body: string, data: Record<string, any>) =>
  sendNotification({ receiverId, senderId, type: NotificationType.SYSTEM, title, body, data }).catch((err) =>
    console.error("leaveNotify: send failed:", err?.message || err)
  );

const run = (label: string, fn: () => Promise<void>) => {
  fn().catch((err) => console.error(`leaveNotify: ${label} failed:`, err?.message || err));
};

/** A new leave request — tell the approvers (and the employee if someone else applied). */
export const notifyLeaveRequested = (leave: any, actorId: number, companyId: number | null): void =>
  run("request", async () => {
    const employeeId = Number(leave.employee_id);
    const [employee, actor, adminIds, managerIds, label] = await Promise.all([
      User.findByPk(employeeId, { attributes: ["id", "firstName", "lastName", "email"] }),
      actorId === employeeId ? null : User.findByPk(actorId, { attributes: ["id", "firstName", "lastName", "email"] }),
      getCompanyAdminIds(companyId),
      getManagersAbove(employeeId),
      leaveLabel(leave),
    ]);
    const who = fullName(employee);
    const when = dateRange(leave);
    const reason = String(leave.reason ?? "").trim();
    const data = dataOf("leave_request", leave);

    const approvers = Array.from(new Set([...managerIds, ...adminIds])).filter((id) => id !== employeeId && id !== actorId);
    await Promise.all(
      approvers.map((id) =>
        send(id, actorId, "Leave Request", `${who} requested ${label} for ${when}${reason ? ` — "${reason.slice(0, 80)}"` : ""}. Please approve or reject.`, data)
      )
    );
    if (actor) {
      await send(employeeId, actorId, "Leave Applied For You", `${fullName(actor)} applied ${label} for you for ${when}. It is waiting for approval.`, data);
    }
  });

/** Approved or rejected — tell the employee. */
export const notifyLeaveDecision = (leave: any, actorId: number): void =>
  run("decision", async () => {
    const approved = leave.status === "approved";
    if (!approved && leave.status !== "rejected") return;
    const employeeId = Number(leave.employee_id);
    if (employeeId === actorId) return;
    const [actor, label] = await Promise.all([
      User.findByPk(actorId, { attributes: ["firstName", "lastName", "email"] }),
      leaveLabel(leave),
    ]);
    await send(
      employeeId,
      actorId,
      approved ? "Leave Approved" : "Leave Rejected",
      `Your ${label} for ${dateRange(leave)} was ${approved ? "approved" : "rejected"} by ${fullName(actor)}.`,
      dataOf(approved ? "leave_approved" : "leave_rejected", leave)
    );
  });

/** Cancelled by an admin / manager (and the day marked present). */
export const notifyLeaveCancelled = (leave: any, actorId: number, presentDate?: string): void =>
  run("cancel", async () => {
    const employeeId = Number(leave.employee_id);
    if (employeeId === actorId) return;
    const [actor, label] = await Promise.all([
      User.findByPk(actorId, { attributes: ["firstName", "lastName", "email"] }),
      leaveLabel(leave),
    ]);
    await send(
      employeeId,
      actorId,
      "Leave Cancelled",
      `Your ${label} for ${dateRange(leave)} was cancelled by ${fullName(actor)}${presentDate ? ` and you were marked present on ${fmt(presentDate)}` : ""}.`,
      dataOf("leave_cancelled", leave, presentDate ? { presentDate } : {})
    );
  });

/** Leave balance assigned / updated for these employees. */
export const notifyLeaveBalanceAssigned = (employeeIds: number[], actorId: number, year: number | null): void =>
  run("balance", async () => {
    const actor = await User.findByPk(actorId, { attributes: ["firstName", "lastName", "email"] });
    const by = fullName(actor);
    await Promise.all(
      Array.from(new Set(employeeIds.map(Number)))
        .filter((id) => id && id !== actorId)
        .map((id) =>
          send(id, actorId, "Leave Balance Updated", `${by} updated your leave balance${year ? ` for ${year}` : ""}. Open Leaves to see it.`, {
            kind: "leave_balance",
            employeeId: id,
            ...(year ? { year } : {}),
          })
        )
    );
  });
