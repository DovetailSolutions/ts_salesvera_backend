import { Router, Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission } from "../../config/checkPermission";
import { createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { reassignTask, getReassignCandidates } from "./taskReassign.service";
import { emitTaskUpdated } from "../../Notigication/task";

// ============================================================
// Task reassignment over REST (web and mobile) — same rules as the socket
// "reassignTask" event (taskReassign.service.ts).
//   GET   /admin|/api/task/reassign-candidates        people you may pick
//   PATCH /admin|/api/task/reassign/:id   { assignedTo, reason? }
// Mounted before the older /admin/task router so its "/:id" route doesn't
// swallow these paths.
// ============================================================
const router = Router();

const callerOf = (req: Request) => {
  const u = req.userData as JwtPayload;
  return { userId: Number(u.userId), role: String(u.role), companyId: (u as any).companyId ? Number((u as any).companyId) : null };
};

router.get("/reassign-candidates", tokenCheck, checkPermission("task", "update"), async (req: Request, res: Response) => {
  try {
    createSuccess(res, "People you can reassign to", await getReassignCandidates(callerOf(req)));
  } catch (error) {
    handleServiceError(res, error);
  }
});

router.patch("/reassign/:id", tokenCheck, checkPermission("task", "update"), async (req: Request, res: Response) => {
  try {
    const r = await reassignTask(callerOf(req), Number(req.params.id), req.body?.assignedTo, req.body?.reason);
    emitTaskUpdated(r.companyId, r.task, [r.task.assignedTo, r.previousAssignee]);
    createSuccess(res, "Task reassigned", r.task);
  } catch (error) {
    handleServiceError(res, error);
  }
});

export default router;
