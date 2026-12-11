import { Server } from "socket.io";
import { Op } from "sequelize";
import { Task, TaskHistory, TaskComment, User, Permission, UserPermission } from "../config/dbConnection";
import { getUserPermissionsFromCache } from "../config/permissionCache";
import { sendNotification } from "../config/notificationService";
import { NotificationType } from "../app/model/Notification";
import { getDirectCreator, getCompanyScopedChildUserIds, collectUserCompanyIds } from "../modules/shared/userHierarchy";
import { getISTDateString } from "../modules/shared/dateUtils";
import { reassignTask, getReassignCandidates, historyUserLabels } from "../modules/task/taskReassign.service";

// Live board updates from outside a socket handler (REST reassign).
let taskIo: Server | null = null;
export const emitTaskUpdated = (companyId: number, payload: any, userIds: (number | null | undefined)[] = []) => {
  if (!taskIo) return;
  taskIo.to(`task:company:${companyId}`).emit("taskUpdated", payload);
  for (const id of new Set(userIds.filter(Boolean).map(Number))) taskIo.to(`task:user:${id}`).emit("taskUpdated", payload);
};

const loadUserPermissionsFromDB = async (userId: number): Promise<string[]> => {
  const userPerms = await UserPermission.findAll({
    where: { userId },
    include: [{ model: Permission, as: "permission", attributes: ["module", "action"] }],
    attributes: [],
  });
  return userPerms.map((up: any) => `${up.permission.module}:${up.permission.action}`);
};

// The tenant check alone let a manager assign (and notify) an employee of a
// DIFFERENT company under the same owner. Refuse an assignee who positively
// belongs to other companies only; indeterminate membership stays allowed,
// same fail-open rule as getCompanyScopedChildUserIds.
const assigneeInCompany = async (assigneeId: number, companyId: number | null | undefined): Promise<boolean> => {
  if (!companyId) return true;
  const companies = (await collectUserCompanyIds([Number(assigneeId)])).get(Number(assigneeId));
  return !companies || companies.size === 0 || companies.has(Number(companyId));
};

const hasPermission = async (userId: number, companyId: number, role: string, action: string): Promise<boolean> => {
  if (role === "super_admin") return true;
  const perms = await getUserPermissionsFromCache(userId, () => loadUserPermissionsFromDB(userId));
  return perms.has(`task:${action}`);
};

// ─── Shared "which tasks can this caller see" where-clause ───────────────────
// admin/super_admin/user see the whole company; employee only ever sees
// tasks assigned to them; manager sees only their OWN hierarchy (themself +
// their recursive team, company-scoped) — NOT the whole company. Centralized
// so the visibility rule is defined once instead of drifting across
// getTaskById/updateTask/comments/history.
//
// FIX: this previously gave managers unrestricted company-wide visibility
// (where.companyId only, no assignedTo restriction at all), which let any
// manager see every other manager's salesperson tasks in the same company —
// a data-isolation leak, not a business rule. getCompanyScopedChildUserIds
// is the same helper ~14 other "my team" endpoints already use.
const buildTaskVisibilityWhere = async (companyId: number, role: string, uid: number, taskId?: number) => {
  const where: any = {};
  if (taskId !== undefined) where.id = taskId;
  if (role !== "super_admin") where.companyId = Number(companyId);
  if (role === "employee") {
    where.assignedTo = uid;
  } else if (role === "manager") {
    const teamIds = await getCompanyScopedChildUserIds(uid, companyId);
    where.assignedTo = { [Op.in]: [uid, ...teamIds] };
  }
  return where;
};

// ─── Record a single field change in task_history ────────────────────────────
const logHistory = async (
  taskId: number,
  changedBy: number,
  field: string,
  oldValue: any,
  newValue: any
) => {
  try {
    await TaskHistory.create({
      taskId,
      changedBy,
      field,
      oldValue: oldValue != null ? String(oldValue) : undefined,
      newValue: newValue != null ? String(newValue) : undefined,
    });
  } catch (err) {
    console.error("logHistory error:", err);
  }
};

// History rows + readable names for "assignedTo" user ids.
const withLabels = (h: any, labels: Record<string, string>) => {
  const j = typeof h?.toJSON === "function" ? h.toJSON() : h;
  if (j.field === "assignedTo") {
    if (j.oldValue && labels[j.oldValue]) j.oldLabel = labels[j.oldValue];
    if (j.newValue && labels[j.newValue]) j.newLabel = labels[j.newValue];
  }
  return j;
};

// ─── Registers all task socket events on the SAME main io namespace ──────────
// chat.ts already sets socket.data.user via io.use() middleware, so auth is shared.
export const initTaskSocket = (io: Server): void => {
  taskIo = io;
  io.on("connection", (socket) => {
    const user = socket.data?.user;
    if (!user) return; // unauthenticated — chat middleware already rejected it

    const { userId, role, companyId } = user;
    const uid = Number(userId);

    // Join task rooms — prefixed so they never clash with chat room IDs
    socket.join(`task:user:${uid}`);
    // Company-wide room mirrors buildTaskVisibilityWhere/getAllTasks: every
    // role except employee sees the whole company board, so every role
    // except employee must also receive its live broadcasts. Previously
    // this only checked ADMIN_MANAGER ("admin"/"super_admin"/"manager"),
    // silently excluding the "user" role — those accounts loaded the full
    // board on connect but then received zero live taskCreated/taskUpdated/
    // taskDeleted events, so drag-and-drop and other edits from teammates
    // never appeared until the page was refreshed.
    if (role !== "employee") {
      socket.join(`task:company:${companyId}`);
    }

    // Emit a task event to the company room AND to the assignee's personal room
    const broadcast = (
      event: "taskCreated" | "taskUpdated" | "taskDeleted",
      payload: Record<string, any>,
      assignedToId?: number
    ) => {
      io.to(`task:company:${companyId}`).emit(event, payload);
      if (assignedToId) {
        io.to(`task:user:${assignedToId}`).emit(event, payload);
      }
    };

    // ── CREATE TASK ──────────────────────────────────────────────────────────
    // client emits: createTask  { title, assignedTo, description?, priority?, dueDate?, tags? }
    socket.on("createTask", async (data) => {
      if (!await hasPermission(uid, companyId, role, "create")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:create permission" });
      }

      const { title, description, priority, dueDate, assignedTo, tags } = data;

      if (!title || !assignedTo) {
        return socket.emit("taskError", { message: "title and assignedTo are required" });
      }

      try {
        const assignee = await (User as any).findByPk(assignedTo, {
          attributes: ["id", "role", "status", "tenantId"],
        });

        if (!assignee || assignee.status !== "active") {
          return socket.emit("taskError", { message: "Assigned user not found or inactive" });
        }

        // Tenant isolation: cannot assign tasks across tenant boundaries
        if (role !== "super_admin") {
          const caller = await (User as any).findByPk(uid, { attributes: ["tenantId"] });
          if (caller?.tenantId && caller.tenantId !== assignee.tenantId) {
            return socket.emit("taskError", { message: "Cannot assign tasks to users outside your tenant" });
          }
          if (!(await assigneeInCompany(assignee.id, companyId))) {
            return socket.emit("taskError", { message: "Cannot assign tasks to users outside your company" });
          }
        }

        const assigneeRole: string = assignee.role;

        if (
          (role === "admin" || role === "super_admin" || role === "manager") &&
          !["manager", "employee"].includes(assigneeRole)
        ) {
          return socket.emit("taskError", { message: "Tasks can only be assigned to managers or sale persons" });
        }

        const task = await Task.create({
          title,
          description,
          priority: priority ?? "medium",
          dueDate: dueDate ?? undefined,
          assignedTo: Number(assignedTo),
          assignedBy: uid,
          companyId: Number(companyId),
          tags: tags ?? null,
        });

        const payload = task.toJSON();

        broadcast("taskCreated", payload, Number(assignedTo));

        await logHistory(task.id, uid, "assignedTo", null, assignedTo);

        // FIX: previously used pushToUser (raw FCM push only) — no DB
        // Notification row, no bell entry, no real-time "notification"
        // socket event. sendNotification does all three plus the push.
        await sendNotification({
          receiverId: Number(assignedTo),
          senderId: uid,
          type: NotificationType.TASK,
          title: "New Task Assigned",
          body: `You have a new task: ${title}`,
          data: { taskId: String(task.id), event: "task_assigned" },
        });
      } catch (err) {
        console.error("createTask socket error:", err);
        socket.emit("taskError", { message: "Internal server error" });
      }
    });

    // ── GET ALL TASKS ────────────────────────────────────────────────────────
    // client emits: getAllTasks  { status?, priority?, assignedTo?, assignedBy?, page?, limit?, tags?, dateScope?, overdue?, requestId? }
    // dateScope ("today" | "history") only applies when status is exactly
    // "completed" — lets the board show "done today" vs a separate task
    // history view without changing default (undated) behavior for every
    // other query (the main kanban board still fetches all statuses at once).
    // overdue (bool) — used by the Task History page's "Overdue" filter:
    // open tasks (not completed/cancelled) whose dueDate has passed. There is
    // no "overdue" status column, so this is expressed as a where-clause
    // instead of a status value.
    // requestId — opaque token the caller can pass through unchanged so it can
    // match a "taskList" response back to the request that triggered it (the
    // Task History page fires one of these per filter/page change and needs
    // to discard stale responses if a newer request's result arrives first).
    socket.on("getAllTasks", async (data = {}) => {
      if (!await hasPermission(uid, companyId, role, "view")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:view permission" });
      }
      const { status, priority, assignedTo, assignedBy, page = 1, limit: limitQ = 20, tags, dateScope, overdue, requestId } = data;
      const pageNum  = Math.max(1, Number(page));
      const limitNum = Math.min(50, Number(limitQ));
      const offset   = (pageNum - 1) * limitNum;

      try {
        const where: any = { companyId: Number(companyId) };

        // employee only ever sees their own tasks; manager is scoped to
        // their own hierarchy (self + recursive team, company-scoped) — NOT
        // the whole company. FIX: this previously had no manager restriction
        // at all (company-wide, same as admin), which let any manager see
        // every other manager's salesperson tasks in the same company.
        let managerTeamIds: number[] | null = null;
        if (role === "employee") {
          where.assignedTo = uid;
        } else if (role === "manager") {
          const teamIds = await getCompanyScopedChildUserIds(uid, companyId);
          managerTeamIds = [uid, ...teamIds];
          where.assignedTo = { [Op.in]: managerTeamIds };
        }

        if (overdue) {
          where.status = { [Op.notIn]: ["completed", "cancelled"] };
          where.dueDate = { [Op.ne]: null, [Op.lt]: new Date() };
        } else if (status) {
          where.status = status;
        }
        if (priority) where.priority = priority;
        if (tags)     where.tags     = tags;
        if (assignedTo && role !== "employee") {
          const requestedId = Number(assignedTo);
          // A manager can narrow the filter to one of their own team members,
          // but not to an arbitrary user id — otherwise the assignedTo query
          // param itself would bypass the hierarchy restriction above.
          if (!managerTeamIds || managerTeamIds.includes(requestedId)) {
            where.assignedTo = requestedId;
          }
        }
        // admin/super_admin/manager can filter by who created/assigned the task
        if (assignedBy && role !== "employee") where.assignedBy = Number(assignedBy);

        if (status === "completed" && (dateScope === "today" || dateScope === "history")) {
          // FIX: was new Date() + setHours(0,0,0,0)/(23,59,59,999) — setHours
          // operates in the server process's OS-local timezone, only landing
          // on the IST calendar day if the OS timezone happens to be set to
          // Asia/Kolkata (not guaranteed on the production host). Parsing an
          // ISO string with an explicit "+05:30" offset is not OS-timezone-
          // dependent, so this is deployment-proof regardless of server tz.
          const istToday = getISTDateString();
          const startOfToday = new Date(`${istToday}T00:00:00.000+05:30`);
          const endOfToday = new Date(`${istToday}T23:59:59.999+05:30`);
          where.completedAt = dateScope === "today"
            ? { [Op.between]: [startOfToday, endOfToday] }
            : { [Op.lt]: startOfToday };
        }

        const { count, rows } = await Task.findAndCountAll({
          where,
          include: [
            { model: User, as: "assignee", attributes: ["id", "firstName", "lastName", "email", "role"] },
            { model: User, as: "creator",  attributes: ["id", "firstName", "lastName", "email", "role"] },
          ],
          order: [["createdAt", "DESC"]],
          limit: limitNum,
          offset,
        });

        socket.emit("taskList", {
          success: true,
          total: count,
          totalPages: Math.ceil(count / limitNum),
          currentPage: pageNum,
          data: rows,
          ...(requestId !== undefined ? { requestId } : {}),
        });
      } catch (err) {
        console.error("getAllTasks socket error:", err);
        socket.emit("taskError", { message: "Internal server error" });
      }
    });

    // ── GET TASK BY ID ───────────────────────────────────────────────────────
    // client emits: getTaskById  { id }
    socket.on("getTaskById", async ({ id }) => {
      if (!await hasPermission(uid, companyId, role, "view")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:view permission" });
      }
      try {
        const where = await buildTaskVisibilityWhere(companyId, role, uid, Number(id));

        const task = await Task.findOne({
          where,
          include: [
            { model: User, as: "assignee", attributes: ["id", "firstName", "lastName", "email", "role"] },
            { model: User, as: "creator",  attributes: ["id", "firstName", "lastName", "email", "role"] },
          ],
        });

        if (!task) return socket.emit("taskError", { message: "Task not found" });

        socket.emit("taskDetail", { success: true, data: task });
      } catch (err) {
        console.error("getTaskById socket error:", err);
        socket.emit("taskError", { message: "Internal server error" });
      }
    });

    // ── UPDATE TASK ──────────────────────────────────────────────────────────
    // client emits: updateTask  { id, title?, description?, status?, priority?, dueDate?, assignedTo?, tags? }
    // employee can only update status of tasks assigned to them
    socket.on("updateTask", async (data) => {
      if (!await hasPermission(uid, companyId, role, "update")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:update permission" });
      }
      const { id, title, description, status, priority, dueDate, assignedTo, tags } = data;

      try {
        // Manager can only update tasks within their own hierarchy — see
        // buildTaskVisibilityWhere.
        const where = await buildTaskVisibilityWhere(companyId, role, uid, Number(id));

        const task = await Task.findOne({ where });
        if (!task) return socket.emit("taskError", { message: "Task not found" });

        const prevAssignee   = task.assignedTo;
        const prevStatus     = task.status;
        const prevPriority   = task.priority;
        const prevTitle      = task.title;
        const prevDesc       = task.description;
        const prevDueDate    = task.dueDate;
        const prevTags       = task.tags;

        if (role === "employee") {
          if (status !== undefined) task.status = status;
        } else {
          if (assignedTo !== undefined) {
            const assignee = await (User as any).findByPk(assignedTo, {
              attributes: ["id", "role", "status", "tenantId"],
            });
            if (!assignee || assignee.status !== "active") {
              return socket.emit("taskError", { message: "Assigned user not found or inactive" });
            }
            // Tenant isolation on reassignment
            if (role !== "super_admin") {
              const caller = await (User as any).findByPk(uid, { attributes: ["tenantId"] });
              if (caller?.tenantId && caller.tenantId !== assignee.tenantId) {
                return socket.emit("taskError", { message: "Cannot assign tasks to users outside your tenant" });
              }
              if (!(await assigneeInCompany(assignee.id, companyId))) {
                return socket.emit("taskError", { message: "Cannot assign tasks to users outside your company" });
              }
            }
            const assigneeRole: string = assignee.role;
            if (
              (role === "admin" || role === "super_admin" || role === "manager") &&
              !["manager", "employee"].includes(assigneeRole)
            ) {
              return socket.emit("taskError", { message: "Tasks can only be assigned to managers or sale persons" });
            }
            task.assignedTo = Number(assignedTo);
          }

          if (title !== undefined)       task.title       = title;
          if (description !== undefined) task.description = description;
          if (status !== undefined)      task.status      = status;
          if (priority !== undefined)    task.priority    = priority;
          if (dueDate !== undefined)     task.dueDate     = dueDate;
          if (tags !== undefined)        task.tags        = tags;
        }

        // Track when a task actually became "completed" — distinguishes
        // "done today" from older completed tasks (task history), which
        // previously had no way to be told apart at all.
        if (status !== undefined && status !== prevStatus) {
          if (status === "completed") task.completedAt = new Date();
          else if (prevStatus === "completed") task.completedAt = null;
        }

        await task.save();

        // Log each changed field
        const historyLogs: Promise<void>[] = [];
        if (assignedTo !== undefined && Number(prevAssignee) !== Number(assignedTo))
          historyLogs.push(logHistory(task.id, uid, "assignedTo", prevAssignee, assignedTo));
        if (status !== undefined && prevStatus !== status)
          historyLogs.push(logHistory(task.id, uid, "status", prevStatus, status));
        if (priority !== undefined && prevPriority !== priority)
          historyLogs.push(logHistory(task.id, uid, "priority", prevPriority, priority));
        if (title !== undefined && prevTitle !== title)
          historyLogs.push(logHistory(task.id, uid, "title", prevTitle, title));
        if (description !== undefined && prevDesc !== description)
          historyLogs.push(logHistory(task.id, uid, "description", prevDesc, description));
        if (dueDate !== undefined && String(prevDueDate) !== String(dueDate))
          historyLogs.push(logHistory(task.id, uid, "dueDate", prevDueDate, dueDate));
        if (tags !== undefined && JSON.stringify(prevTags ?? []) !== JSON.stringify(tags ?? []))
          historyLogs.push(logHistory(task.id, uid, "tags", (prevTags ?? []).join(", "), (tags ?? []).join(", ")));
        await Promise.all(historyLogs);

        const payload = task.toJSON();

        broadcast("taskUpdated", payload, task.assignedTo ? Number(task.assignedTo) : undefined);

        // Also notify previous assignee if task was reassigned
        if (
          assignedTo !== undefined &&
          prevAssignee &&
          Number(prevAssignee) !== Number(assignedTo)
        ) {
          io.to(`task:user:${prevAssignee}`).emit("taskUpdated", payload);

          await sendNotification({
            receiverId: Number(assignedTo),
            senderId: uid,
            type: NotificationType.TASK,
            title: "Task Reassigned",
            body: `Task updated: ${task.title}`,
            data: { taskId: String(task.id), event: "task_updated" },
          });
        }

        // Task completed → escalate up the chain: notify whoever assigned
        // it (if not the completer) and the completer's own direct
        // manager/admin (employee → their manager; manager → their
        // admin), deduped so the same person never gets notified twice.
        // Previously no completion notification existed at all.
        if (status !== undefined && status === "completed" && prevStatus !== "completed") {
          const recipients = new Set<number>();
          if (task.assignedBy && Number(task.assignedBy) !== uid) recipients.add(Number(task.assignedBy));

          const directCreator = await getDirectCreator(uid);
          if (directCreator && directCreator.id !== uid) recipients.add(directCreator.id);

          await Promise.all(
            Array.from(recipients).map((receiverId) =>
              sendNotification({
                receiverId,
                senderId: uid,
                type: NotificationType.TASK,
                title: "Task Completed",
                body: `"${task.title}" was marked completed.`,
                data: { taskId: String(task.id), event: "task_completed" },
              })
            )
          );
        }
      } catch (err) {
        console.error("updateTask socket error:", err);
        socket.emit("taskError", { message: "Internal server error" });
      }
    });

    // ── GET TASK HISTORY ─────────────────────────────────────────────────────
    // client emits: getTaskHistory  { id }              → one task's audit trail (unchanged behavior)
    // client emits: getTaskHistory  { page?, limit? }    → company-wide activity feed, paginated
    // (no id) — previously this second mode didn't actually exist: the
    // frontend's "Global Activity Feed" called getTaskHistory({}), which
    // silently resolved to `taskId: NaN` and always returned an empty list.
    socket.on("getTaskHistory", async (data = {}) => {
      if (!await hasPermission(uid, companyId, role, "view")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:view permission" });
      }
      const { id } = data;
      try {
        if (id !== undefined) {
          const where = await buildTaskVisibilityWhere(companyId, role, uid, Number(id));
          const task = await Task.findOne({ where, attributes: ["id"] });
          if (!task) return socket.emit("taskError", { message: "Task not found" });

          const history = await TaskHistory.findAll({
            where: { taskId: Number(id) },
            include: [
              { model: User, as: "changedByUser", attributes: ["id", "firstName", "lastName", "email", "role"] },
            ],
            order: [["createdAt", "ASC"]],
          });

          const labels = await historyUserLabels(history);
          return socket.emit("taskHistory", { success: true, taskId: Number(id), data: history.map((h: any) => withLabels(h, labels)) });
        }

        // Global mode — company-wide (or own-tasks-only for employee),
        // paginated, newest first.
        const { page = 1, limit: limitQ = 20 } = data;
        const pageNum  = Math.max(1, Number(page));
        const limitNum = Math.min(50, Number(limitQ));
        const offset   = (pageNum - 1) * limitNum;

        const taskWhere = await buildTaskVisibilityWhere(companyId, role, uid);

        const { count, rows } = await TaskHistory.findAndCountAll({
          include: [
            { model: Task, as: "task", where: taskWhere, attributes: ["id", "title"], required: true },
            { model: User, as: "changedByUser", attributes: ["id", "firstName", "lastName", "email", "role"] },
          ],
          order: [["createdAt", "DESC"]],
          limit: limitNum,
          offset,
        });

        const labels = await historyUserLabels(rows);
        socket.emit("taskHistory", {
          success: true,
          total: count,
          totalPages: Math.ceil(count / limitNum),
          currentPage: pageNum,
          data: rows.map((h: any) => withLabels(h, labels)),
        });
      } catch (err) {
        console.error("getTaskHistory socket error:", err);
        socket.emit("taskError", { message: "Internal server error" });
      }
    });

    // ── REASSIGN TASK ────────────────────────────────────────────────────────
    // client emits: getReassignCandidates  {}                       → "reassignCandidates" { data: users[] }
    // client emits: reassignTask  { id, assignedTo, reason? }         → "taskReassigned" { task } (+ taskUpdated broadcast)
    // Admin / owner, manager and employee (employee: own tasks only) —
    // rules in modules/task/taskReassign.service.ts.
    socket.on("getReassignCandidates", async () => {
      try {
        const data = await getReassignCandidates({ userId: uid, role, companyId: companyId ? Number(companyId) : null });
        socket.emit("reassignCandidates", { success: true, data });
      } catch (err: any) {
        socket.emit("taskError", { message: err?.message || "Couldn't load people" });
      }
    });

    socket.on("reassignTask", async ({ id, assignedTo, reason } = {} as any) => {
      if (!await hasPermission(uid, companyId, role, "update")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:update permission" });
      }
      try {
        const r = await reassignTask({ userId: uid, role, companyId: companyId ? Number(companyId) : null }, Number(id), assignedTo, reason);
        emitTaskUpdated(r.companyId, r.task, [r.task.assignedTo, r.previousAssignee]);
        socket.emit("taskReassigned", { success: true, task: r.task });
      } catch (err: any) {
        socket.emit("taskError", { message: err?.message || "Couldn't reassign the task" });
      }
    });

    // ── DELETE TASK ──────────────────────────────────────────────────────────
    // client emits: deleteTask  { id }
    socket.on("deleteTask", async ({ id }) => {
      // Admins, managers and employees never delete tasks, whatever permissions
      // they were granted — only the owner / super_admin.
      if (!["super_admin", "user"].includes(String(role))) {
        return socket.emit("taskError", { message: "Only the company owner can delete tasks" });
      }
      if (!await hasPermission(uid, companyId, role, "delete")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:delete permission" });
      }

      try {
        const where: any = { id, companyId: Number(companyId) };

        const task = await Task.findOne({ where });
        if (!task) return socket.emit("taskError", { message: "Task not found" });

        const assignedToId = task.assignedTo;
        await task.destroy();

        broadcast("taskDeleted", { id: Number(id) }, assignedToId ? Number(assignedToId) : undefined);
      } catch (err) {
        console.error("deleteTask socket error:", err);
        socket.emit("taskError", { message: "Internal server error" });
      }
    });

    // ── GET TASK COMMENTS ────────────────────────────────────────────────────
    // client emits: getTaskComments  { taskId }
    socket.on("getTaskComments", async ({ taskId }) => {
      if (!await hasPermission(uid, companyId, role, "view")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:view permission" });
      }
      try {
        const where = await buildTaskVisibilityWhere(companyId, role, uid, Number(taskId));
        const task = await Task.findOne({ where, attributes: ["id"] });
        if (!task) return socket.emit("taskError", { message: "Task not found" });

        const comments = await TaskComment.findAll({
          where: { taskId: Number(taskId) },
          include: [{ model: User, as: "author", attributes: ["id", "firstName", "lastName", "email", "role"] }],
          order: [["createdAt", "ASC"]],
        });

        socket.emit("taskComments", { success: true, taskId: Number(taskId), data: comments });
      } catch (err) {
        console.error("getTaskComments socket error:", err);
        socket.emit("taskError", { message: "Internal server error" });
      }
    });

    // ── ADD TASK COMMENT ─────────────────────────────────────────────────────
    // client emits: addTaskComment  { taskId, body }
    // Commenting only requires being able to see the task (same bar Jira
    // uses — anyone who can view a ticket can comment on it), not
    // task:update, which stays reserved for actually changing fields.
    socket.on("addTaskComment", async ({ taskId, body }) => {
      if (!await hasPermission(uid, companyId, role, "view")) {
        return socket.emit("taskError", { message: "Forbidden — you do not have task:view permission" });
      }
      const trimmedBody = typeof body === "string" ? body.trim() : "";
      if (!taskId || !trimmedBody) {
        return socket.emit("taskError", { message: "taskId and a non-empty body are required" });
      }
      try {
        const where = await buildTaskVisibilityWhere(companyId, role, uid, Number(taskId));
        const task = await Task.findOne({ where });
        if (!task) return socket.emit("taskError", { message: "Task not found" });

        const comment = await TaskComment.create({ taskId: Number(taskId), userId: uid, body: trimmedBody });
        const author = await (User as any).findByPk(uid, { attributes: ["id", "firstName", "lastName", "email", "role"] });
        const payload = { ...comment.toJSON(), author };

        io.to(`task:company:${companyId}`).emit("taskCommentAdded", payload);
        if (task.assignedTo) io.to(`task:user:${task.assignedTo}`).emit("taskCommentAdded", payload);

        const recipients = new Set<number>();
        if (task.assignedTo && Number(task.assignedTo) !== uid) recipients.add(Number(task.assignedTo));
        if (task.assignedBy && Number(task.assignedBy) !== uid) recipients.add(Number(task.assignedBy));

        await Promise.all(
          Array.from(recipients).map((receiverId) =>
            sendNotification({
              receiverId,
              senderId: uid,
              type: NotificationType.TASK,
              title: "New Comment",
              body: `${author?.firstName || "Someone"} commented on "${task.title}"`,
              data: { taskId: String(task.id), event: "task_comment_added" },
            })
          )
        );
      } catch (err) {
        console.error("addTaskComment socket error:", err);
        socket.emit("taskError", { message: "Internal server error" });
      }
    });
  });
};

  



