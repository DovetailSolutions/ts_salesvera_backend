import { Router, Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import { createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { getEmployee360 } from "./employee360.service";

// GET /admin/employee-360/:userId?from=YYYY-MM-DD&to=YYYY-MM-DD
// Admin / owner / manager (/ super_admin): one team member's full picture.
// See employee360.service.ts.
const router = Router();

router.get(
  "/employee-360/:userId",
  tokenCheck,
  authorizeRoles("super_admin", "user", "admin", "manager"),
  async (req: Request, res: Response) => {
    try {
      const u = req.userData as JwtPayload;
      const data = await getEmployee360(
        {
          userId: Number((u as any).userId),
          role: String((u as any).role),
          companyId: (u as any).companyId ? Number((u as any).companyId) : null,
        },
        req.params.userId,
        req.query.from,
        req.query.to
      );
      createSuccess(res, "Employee details fetched", data);
    } catch (error) {
      handleServiceError(res, error);
    }
  }
);

export default router;
