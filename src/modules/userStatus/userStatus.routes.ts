import { Router, Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import { createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { setUserStatus } from "./userStatus.service";

// ============================================================
// PATCH /admin/users/:userId/status   { status: "active" | "deActive" }
//
// Admin / owner / super_admin activate or deactivate a manager or employee
// on their own company team. A deactivated user can't log in (web or app)
// and every open session is cut off at once.
// ============================================================

const router = Router();

router.patch(
  "/users/:userId/status",
  tokenCheck,
  authorizeRoles("super_admin", "admin", "user"),
  async (req: Request, res: Response) => {
    try {
      const u = req.userData as JwtPayload;
      const result = await setUserStatus(
        {
          userId: Number((u as any).userId),
          role: String((u as any).role),
          companyId: (u as any).companyId ? Number((u as any).companyId) : null,
        },
        Number(req.params.userId),
        req.body?.status
      );
      createSuccess(res, result.status === "active" ? "User activated" : "User deactivated", result);
    } catch (error) {
      handleServiceError(res, error);
    }
  }
);

export default router;
