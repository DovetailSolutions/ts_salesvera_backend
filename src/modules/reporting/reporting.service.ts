import { User, sequelize } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { dropFellowAdmins, getCompanyScopedChildUserIds, collectUserCompanyIds } from "../shared/userHierarchy";
import { sendNotification } from "../../config/notificationService";
import { NotificationType } from "../../app/model/Notification";

// ============================================================
// Who an employee reports to (the "Assigned Under" person).
//
// The team tree is the UserCreators link (user → the person above them)
// plus users.createdBy; every team list, report and permission scope walks
// it. Moving an employee therefore moves them — and what their manager can
// see — everywhere at once.
//
//   PATCH /admin/users/:userId/reporting  { managerId: number | null }
//     managerId = a manager on the caller's team → the employee now reports
//                 to that manager;
//     managerId = null → the employee reports directly to the caller (admin
//                 or owner), e.g. taking them back from a manager.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

const nameOf = (u: any) => [u?.firstName, u?.lastName].map((s) => (s ?? "").trim()).filter(Boolean).join(" ") || u?.email || `User #${u?.id}`;

export const setReportingManager = async (caller: Caller, employeeIdInput: unknown, managerIdInput: unknown) => {
  const employeeId = Number(employeeIdInput);
  if (!Number.isInteger(employeeId) || employeeId <= 0) throw new ServiceError("Valid userId is required");
  const managerId = managerIdInput === null || managerIdInput === undefined || managerIdInput === "" ? null : Number(managerIdInput);
  if (managerId !== null && (!Number.isInteger(managerId) || managerId <= 0)) throw new ServiceError("managerId must be a manager's id, or null to keep the employee under you");

  const team = await dropFellowAdmins(caller.userId, await getCompanyScopedChildUserIds(caller.userId, caller.companyId));

  const employee: any = await User.findByPk(employeeId, {
    attributes: ["id", "role", "status", "firstName", "lastName", "email", "createdBy"],
    include: [{ model: User, as: "creators", attributes: ["id", "role", "firstName", "lastName", "email"], through: { attributes: [] } }],
  });
  if (!employee || employee.status === "delete") throw new ServiceError("Employee not found", 404);
  if (!team.includes(employeeId)) throw new ServiceError("This employee is not on your team", 403);
  if (employee.role !== "employee") throw new ServiceError("Only employees can be moved between managers", 400);

  let newParent: any;
  if (managerId === null) {
    newParent = await User.findByPk(caller.userId, { attributes: ["id", "role", "firstName", "lastName", "email"] });
  } else {
    if (!team.includes(managerId)) throw new ServiceError("That manager is not on your team", 403);
    newParent = await User.findByPk(managerId, { attributes: ["id", "role", "status", "firstName", "lastName", "email"] });
    if (!newParent || newParent.role !== "manager") throw new ServiceError("Choose a manager", 400);
    if (newParent.status !== "active") throw new ServiceError("That manager's account is inactive", 400);
    // Same company as the employee (when both are known).
    if (caller.companyId) {
      const companies = await collectUserCompanyIds([managerId]);
      const set = companies.get(managerId);
      if (set && set.size > 0 && !set.has(Number(caller.companyId))) throw new ServiceError("That manager belongs to another company", 400);
    }
  }

  const previous = (employee.creators || [])[0] || null;
  if (previous && Number(previous.id) === Number(newParent.id) && (employee.creators || []).length === 1) {
    return {
      employeeId,
      employee: nameOf(employee),
      changed: false,
      from: { id: previous.id, name: nameOf(previous), role: previous.role },
      to: { id: newParent.id, name: nameOf(newParent), role: newParent.role },
    };
  }

  await sequelize.transaction(async (t) => {
    await employee.setCreators([newParent.id], { transaction: t });
    await User.update({ createdBy: newParent.id } as any, { where: { id: employeeId }, transaction: t });
  });

  // Tell the employee and the managers involved (in-app + push).
  const who = nameOf(employee);
  const notify = (receiverId: number, title: string, body: string) =>
    sendNotification({
      receiverId,
      senderId: caller.userId,
      type: NotificationType.SYSTEM,
      title,
      body,
      data: { kind: "reporting_changed", employeeId, managerId: newParent.id },
    }).catch((err) => console.error("reporting: notification failed:", err));
  notify(employeeId, "Reporting manager changed", `You now report to ${nameOf(newParent)}.`);
  if (newParent.role === "manager") notify(newParent.id, "New team member", `${who} now reports to you.`);
  if (previous && previous.role === "manager" && Number(previous.id) !== Number(newParent.id)) {
    notify(previous.id, "Team member moved", `${who} no longer reports to you.`);
  }

  return {
    employeeId,
    employee: who,
    changed: true,
    from: previous ? { id: previous.id, name: nameOf(previous), role: previous.role } : null,
    to: { id: newParent.id, name: nameOf(newParent), role: newParent.role },
  };
};
