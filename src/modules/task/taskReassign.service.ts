import { Op } from "sequelize";
import { Task, TaskHistory, User } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { sendNotification } from "../../config/notificationService";
import { NotificationType } from "../../app/model/Notification";
import { getCompanyScopedChildUserIds, getManagersAbove } from "../shared/userHierarchy";
import { resolveCompanyEmployeeIds } from "../shared/companyAccess";

// ============================================================
// Reassign an existing task to someone else — admin / owner, manager AND
// employee (web socket "reassignTask", REST PATCH /admin|/api/task/reassign/:id).
//
// Who can be picked (only active employees / managers):
//   admin / owner   anyone in the company
//   manager         themself and their team
//   employee        only a task assigned to them, to their manager(s) or a
//                   teammate under the same manager
// The change is kept in task_history ("assignedTo" old → new, plus a
// "reassignNote" row with the reason) and the new assignee, the previous
// assignee and the person who created the task are notified.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

const CLOSED = ["completed", "cancelled"];
const ASSIGNABLE_ROLES = ["employee", "manager"];
const fullName = (u: any) =>
  [u?.firstName, u?.lastName].map((p) => String(p ?? "").trim()).filter(Boolean).join(" ") || u?.email || "Someone";

// Task the caller can see (same rule as the task board).
const findVisibleTask = async (caller: Caller, taskId: number) => {
  if (!Number.isInteger(taskId) || taskId <= 0) throw new ServiceError("Valid task id is required");
  const where: any = { id: taskId };
  if (caller.role !== "super_admin") where.companyId = Number(caller.companyId);
  if (caller.role === "employee") where.assignedTo = caller.userId;
  else if (caller.role === "manager") {
    const team = await getCompanyScopedChildUserIds(caller.userId, caller.companyId);
    where.assignedTo = { [Op.in]: [caller.userId, ...team] };
  }
  const task: any = await Task.findOne({ where });
  if (!task) throw new ServiceError(caller.role === "employee" ? "You can only reassign tasks assigned to you" : "Task not found", 404);
  return task;
};

/** People this caller may hand a task to. */
export const getReassignCandidates = async (caller: Caller): Promise<any[]> => {
  let ids: number[] = [];
  if (["admin", "user", "super_admin"].includes(caller.role)) {
    const roster = caller.companyId ? await resolveCompanyEmployeeIds(Number(caller.companyId)) : { allIds: [] as number[] };
    const team = await getCompanyScopedChildUserIds(caller.userId, caller.companyId);
    ids = [...roster.allIds, ...team];
  } else if (caller.role === "manager") {
    ids = [caller.userId, ...(await getCompanyScopedChildUserIds(caller.userId, caller.companyId))];
  } else if (caller.role === "employee") {
    const managers = await getManagersAbove(caller.userId);
    const teams = await Promise.all(managers.map((m) => getCompanyScopedChildUserIds(m, caller.companyId)));
    ids = [...managers, ...teams.flat()].filter((id) => Number(id) !== caller.userId);
  }
  const unique = Array.from(new Set(ids.map(Number))).filter(Boolean);
  if (!unique.length) return [];
  const rows: any[] = await (User as any).findAll({
    where: { id: { [Op.in]: unique }, role: { [Op.in]: ASSIGNABLE_ROLES }, status: "active" },
    attributes: ["id", "firstName", "lastName", "email", "role"],
    order: [["role", "DESC"], ["firstName", "ASC"]],
  });
  return rows.map((r) => r.toJSON());
};

export const reassignTask = async (caller: Caller, taskId: number, assignedTo: unknown, reason: unknown) => {
  const task = await findVisibleTask(caller, Number(taskId));
  if (CLOSED.includes(task.status)) throw new ServiceError(`This task is already ${task.status} — it can't be reassigned`);

  const targetId = Number(assignedTo);
  if (!Number.isInteger(targetId) || targetId <= 0) throw new ServiceError("Choose who to reassign the task to");
  if (targetId === Number(task.assignedTo)) throw new ServiceError("The task is already assigned to this person");

  const note = String(reason ?? "").trim();
  if (note.length > 300) throw new ServiceError("Reason is too long (max 300 characters)");

  const candidates = await getReassignCandidates(caller);
  const target = candidates.find((c) => Number(c.id) === targetId);
  if (!target) {
    throw new ServiceError(
      caller.role === "employee"
        ? "You can reassign only to your manager or a teammate"
        : caller.role === "manager"
          ? "You can reassign only to yourself or someone in your team"
          : "This person is not an active employee or manager of your company",
      403
    );
  }

  const prevAssignee = Number(task.assignedTo) || null;
  task.assignedTo = targetId;
  await task.save();

  await TaskHistory.create({ taskId: task.id, changedBy: caller.userId, field: "assignedTo", oldValue: prevAssignee != null ? String(prevAssignee) : undefined, newValue: String(targetId) } as any);
  if (note) await TaskHistory.create({ taskId: task.id, changedBy: caller.userId, field: "reassignNote", newValue: note } as any);

  // Notifications (never fail the reassignment).
  const [actor, prev]: any[] = await Promise.all([
    User.findByPk(caller.userId, { attributes: ["id", "firstName", "lastName", "email"] }),
    prevAssignee ? User.findByPk(prevAssignee, { attributes: ["id", "firstName", "lastName", "email"] }) : null,
  ]);
  const by = fullName(actor);
  const why = note ? ` Reason: ${note}` : "";
  const data = { taskId: String(task.id), event: "task_reassigned" };
  const notify = (receiverId: number, title: string, body: string) =>
    sendNotification({ receiverId, senderId: caller.userId, type: NotificationType.TASK, title, body, data }).catch((e) =>
      console.error("taskReassign: notify failed:", e?.message || e)
    );
  const told = new Set<number>([caller.userId]);
  told.add(targetId);
  // "(from X)" only when someone other than the previous assignee moved it.
  const fromPrev = prev && prevAssignee !== caller.userId ? ` (from ${fullName(prev)})` : "";
  await notify(targetId, "Task Assigned To You", `${by} reassigned "${task.title}" to you${fromPrev}.${why}`);
  if (prevAssignee && !told.has(prevAssignee)) {
    told.add(prevAssignee);
    await notify(prevAssignee, "Task Reassigned", `"${task.title}" was reassigned from you to ${fullName(target)} by ${by}.${why}`);
  }
  const creator = Number(task.assignedBy);
  if (creator && !told.has(creator)) {
    await notify(creator, "Task Reassigned", `${by} reassigned "${task.title}" to ${fullName(target)}${prev && prevAssignee !== caller.userId ? ` (was ${fullName(prev)})` : ""}.${why}`);
  }

  const full: any = await Task.findByPk(task.id, {
    include: [
      { model: User, as: "assignee", attributes: ["id", "firstName", "lastName", "email", "role"] },
      { model: User, as: "creator", attributes: ["id", "firstName", "lastName", "email", "role"] },
    ],
  });
  return { task: full ? full.toJSON() : task.toJSON(), previousAssignee: prevAssignee, companyId: Number(task.companyId) };
};

/** Names for "assignedTo" history values (user ids) → { id: "First Last" }. */
export const historyUserLabels = async (entries: any[]): Promise<Record<string, string>> => {
  const ids = new Set<number>();
  for (const e of entries) {
    const f = e.field ?? e.get?.("field");
    if (f !== "assignedTo") continue;
    for (const v of [e.oldValue ?? e.get?.("oldValue"), e.newValue ?? e.get?.("newValue")]) if (v && /^\d+$/.test(String(v))) ids.add(Number(v));
  }
  if (!ids.size) return {};
  const users: any[] = await (User as any).findAll({ where: { id: { [Op.in]: [...ids] } }, attributes: ["id", "firstName", "lastName", "email"] });
  return Object.fromEntries(users.map((u) => [String(u.id), fullName(u)]));
};
