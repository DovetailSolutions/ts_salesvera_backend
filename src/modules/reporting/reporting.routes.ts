import { Router, Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import { createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { setReportingManager } from "./reporting.service";

// PATCH /admin/users/:userId/reporting  { managerId: number | null }
// Admin / owner: put an employee under a manager, or (null) back under
// themselves. See reporting.service.ts.
const router = Router();

router.patch("/users/:userId/reporting", tokenCheck, authorizeRoles("admin", "user"), async (req: Request, res: Response) => {
  try {
    const u = req.userData as JwtPayload;
    const result = await setReportingManager(
      {
        userId: Number((u as any).userId),
        role: String((u as any).role),
        companyId: (u as any).companyId ? Number((u as any).companyId) : null,
      },
      req.params.userId,
      req.body?.managerId
    );
    createSuccess(
      res,
      result.changed ? `${result.employee} now reports to ${result.to.name}` : `${result.employee} already reports to ${result.to.name}`,
      result
    );
  } catch (error) {
    handleServiceError(res, error);
  }
});

export default router;
