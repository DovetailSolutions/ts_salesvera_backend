import { Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { createSuccess, badRequest } from "../../app/middlewear/errorMessage";
import * as ManagerDashboardService from "./managerDashboard.service";

// GET /admin/manager-dashboard/today — manager only (see routes).
export const getToday = async (req: Request, res: Response): Promise<void> => {
  try {
    const u = req.userData as JwtPayload;
    const data = await ManagerDashboardService.getToday({
      userId: Number(u.userId),
      role: String(u.role),
      companyId: (u as any)?.companyId ? Number((u as any).companyId) : null,
    });
    createSuccess(res, "Manager dashboard", data);
  } catch (error) {
    badRequest(res, error instanceof Error ? error.message : "Something went wrong");
  }
};
