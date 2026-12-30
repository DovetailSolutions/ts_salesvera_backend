import { Router, Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import { createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { getTeamCalendar } from "./teamCalendar.service";

// GET /admin/team-calendar?from=YYYY-MM-DD&to=YYYY-MM-DD
// Admin / owner / manager: leave, meetings, holidays, birthdays, tasks and
// lead follow-ups of their team, date-wise. See teamCalendar.service.ts.
const router = Router();

router.get(
  "/team-calendar",
  tokenCheck,
  authorizeRoles("super_admin", "user", "admin", "manager"),
  async (req: Request, res: Response) => {
    try {
      const u = req.userData as JwtPayload;
      const data = await getTeamCalendar(
        {
          userId: Number((u as any).userId),
          role: String((u as any).role),
          companyId: (u as any).companyId ? Number((u as any).companyId) : null,
        },
        req.query.from,
        req.query.to
      );
      createSuccess(res, "Team calendar fetched", data);
    } catch (error) {
      handleServiceError(res, error);
    }
  }
);

export default router;
