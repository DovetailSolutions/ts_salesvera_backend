import { Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { createSuccess, badRequest, forbidden } from "../../app/middlewear/errorMessage";
import { ServiceError } from "../shared/serviceError";
import * as ReportsService from "./reports.service";
import * as ReportsExport from "./reportsExport.service";
import { getCompanySubscription, resolveTenantUserId } from "../subscription/featureAccess.service";

const handleServiceError = (res: Response, error: unknown) => {
  if (error instanceof ServiceError) {
    if (error.status === 403) return forbidden(res, error.message);
    return badRequest(res, error.message);
  }
  const errorMessage = error instanceof Error ? error.message : "Something went wrong";
  return badRequest(res, errorMessage);
};

export const generateReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const { companyId, fromDate, toDate } = req.query;
    const result = await ReportsService.generateReport(
      Number(userData.userId),
      userData.role as string | undefined,
      Number(companyId),
      String(fromDate || ""),
      String(toDate || "")
    );
    // Sections outside the tenant's plan come back empty, with the list of
    // what was left out, so a Lite tenant still gets its attendance/leave
    // report but never Pro/Advance data.
    const ent = await getCompanySubscription(
      await resolveTenantUserId(Number(userData.userId), String(userData.role))
    );
    const excluded: string[] = [];
    const r: any = result;
    if (!ent.features.client_visits) { r.meetings = []; excluded.push("meetings"); }
    if (!ent.features.expenses) { r.expenses = []; excluded.push("expenses"); }
    if (!ent.features.order_management) { r.quotations = []; r.invoices = []; excluded.push("quotations", "invoices"); }
    r.excludedByPlan = excluded;
    createSuccess(res, "Report generated successfully", r);
  } catch (error) {
    handleServiceError(res, error);
  }
};

const callerOf = (req: Request) => {
  const u = req.userData as JwtPayload;
  return { userId: Number(u.userId), role: String(u.role) };
};

// GET /admin/reports/overview?companyId&fromDate&toDate — rows per module.
export const reportOverview = async (req: Request, res: Response): Promise<void> => {
  try {
    createSuccess(res, "Report overview", await ReportsExport.overview(callerOf(req), req.query));
  } catch (error) {
    handleServiceError(res, error);
  }
};

// GET /admin/reports/download?companyId&fromDate&toDate&modules=attendance,leaves|all
export const downloadReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const file = await ReportsExport.download(callerOf(req), req.query);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Report-Modules, X-Report-Skipped");
    res.setHeader("X-Report-Modules", file.modules.join(","));
    res.setHeader("X-Report-Skipped", file.skippedByPlan.join(","));
    res.send(file.body);
  } catch (error) {
    handleServiceError(res, error);
  }
};
