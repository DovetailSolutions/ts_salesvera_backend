import { Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { createSuccess, badRequest, forbidden } from "../../app/middlewear/errorMessage";
import { ServiceError } from "../shared/serviceError";
import * as PolicyService from "./attendancePolicy.service";
import * as PolicyImpact from "./attendancePolicy.impact";

// ============================================================
// Attendance policy controller — thin HTTP layer. The caller (id, role,
// active company) always comes from req.userData resolved by tokenCheck;
// nothing that scopes or authorizes an action is read from the request.
// ============================================================

const actorOf = (req: Request): PolicyService.PolicyActor => {
  const userData = req.userData as JwtPayload;
  return {
    userId: Number(userData?.userId),
    role: String(userData?.role),
    companyId: userData?.companyId != null ? Number(userData.companyId) : null,
  };
};

const handleError = (res: Response, error: unknown) => {
  if (error instanceof ServiceError) {
    if (error.status === 403) return forbidden(res, error.message, error.meta ?? {});
    if (error.status === 404 || error.status === 409) return res.status(error.status).json({ success: false, code: error.status, message: error.message, data: error.meta ?? {} });
    return badRequest(res, error.message, error.meta ?? {});
  }
  console.error("Attendance policy module error:", error);
  return res.status(500).json({ success: false, code: 500, message: "Something went wrong", data: {} });
};

const wrap =
  (message: string, handler: (req: Request) => Promise<any>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      createSuccess(res, message, await handler(req));
    } catch (error) {
      handleError(res, error);
    }
  };

export const getPolicies = wrap("Attendance policies loaded", (req) => PolicyService.getPolicies(actorOf(req)));
export const savePolicy = wrap("Attendance policy saved", (req) => PolicyService.savePolicy(actorOf(req), req.body));
export const previewPolicy = wrap("Attendance policy preview", (req) => PolicyService.previewPolicy(actorOf(req), req.body));
export const cancelPolicy = wrap("Scheduled attendance policy cancelled", (req) => PolicyService.cancelScheduledPolicy(actorOf(req), req.params.id));
export const followCompany = wrap("Shift now follows the company-wide policy", (req) => PolicyService.followCompanyPolicy(actorOf(req), req.body));
export const previewImpact = wrap("Attendance policy impact", (req) => PolicyImpact.previewPolicyImpact(actorOf(req), req.body));
