import { Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { createSuccess, badRequest, forbidden, notFound, conflict } from "../../app/middlewear/errorMessage";
import { ServiceError } from "../shared/serviceError";
import * as AccessExtensionService from "./accessExtension.service";

// ============================================================
// Access-extension controller — thin HTTP layer. Every value that
// authorizes or scopes a mutation (callerId, callerRole) comes from the
// verified JWT (req.userData), never the request body — see
// accessExtension.service.ts for why (a caller cannot request/approve on
// another tenant's behalf by supplying a different id).
// ============================================================

const handleServiceError = (res: Response, error: unknown) => {
  if (error instanceof ServiceError) {
    if (error.status === 403) return forbidden(res, error.message);
    if (error.status === 404) return notFound(res, error.message);
    if (error.status === 409) return conflict(res, error.message);
    return badRequest(res, error.message, error.meta);
  }
  const errorMessage = error instanceof Error ? error.message : "Something went wrong";
  return badRequest(res, errorMessage);
};

const getPagination = (req: Request) => {
  const page = Number(req.query.page || 1);
  const limit = Number(req.query.limit || 10);
  const offset = (page - 1) * limit;
  return { page, limit, offset };
};

// GET /admin/access-status — the caller's own TENANT's subscription, usage
// and expiry. Available to the tenant owner ("user") and to an admin of that
// tenant; the service resolves which tenant that is from the caller's own
// record, so nothing here is client-controllable.
export const getMyAccessStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const status = await AccessExtensionService.getMyAccessStatus(Number(userData?.userId), (userData as any)?.role);
    createSuccess(res, "Access status fetched", status);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const getAccessNotice = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const notice = await AccessExtensionService.getAccessNotice(Number(userData?.userId), (userData as any)?.role);
    createSuccess(res, "Access notice fetched", notice);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// POST /admin/access-extension-requests — tenant owner ("user") only.
export const submitExtensionRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const request = await AccessExtensionService.submitExtensionRequest(
      Number(userData?.userId),
      (userData as any)?.role,
      req.body
    );
    createSuccess(res, "Extension request submitted", request);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// GET /admin/access-extension-requests — the caller's own requests.
export const listMyExtensionRequests = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const { page, limit, offset } = getPagination(req);
    const result = await AccessExtensionService.listMyExtensionRequests(
      Number(userData?.userId),
      (userData as any)?.role,
      page,
      limit,
      offset
    );
    createSuccess(res, "Extension requests fetched", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// POST /admin/access-extension-requests/:id/cancel — withdraw one of the
// caller's own tenant's pending requests (owner or admin). Tenant and
// status are checked in the service; the id is the only client input.
export const cancelExtensionRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const request = await AccessExtensionService.cancelExtensionRequest(
      Number(userData?.userId),
      (userData as any)?.role,
      Number(req.params.id)
    );
    createSuccess(res, "Request withdrawn", request);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// GET /super-admin/access-extension-requests — every tenant's requests.
export const listAllExtensionRequests = async (req: Request, res: Response): Promise<void> => {
  try {
    const { page, limit, offset } = getPagination(req);
    const status = req.query.status ? String(req.query.status) : undefined;
    const requestType = req.query.requestType ? String(req.query.requestType) : undefined;
    const ownerUserId = Number(req.query.ownerUserId) || undefined;
    const result = await AccessExtensionService.listAllExtensionRequests(
      { status, requestType, ownerUserId },
      page,
      limit,
      offset
    );
    createSuccess(res, "Extension requests fetched", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// POST /super-admin/access-extension-requests/:id/approve
export const approveExtensionRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const requestId = Number(req.params.id);
    if (!requestId) { badRequest(res, "A valid request id is required"); return; }
    // approvedEmployeeLimit is optional: it lets a Super Admin grant a
    // different number than the tenant asked for. Validated in the service —
    // this layer never decides what is allowed.
    const rawApproved = req.body?.approvedEmployeeLimit;
    const request = await AccessExtensionService.approveExtensionRequest(
      Number(userData?.userId),
      requestId,
      req.body?.reviewComment,
      rawApproved === undefined || rawApproved === null || rawApproved === ""
        ? undefined
        : { approvedEmployeeLimit: Number(rawApproved) }
    );
    createSuccess(res, "Extension request approved", request);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// POST /super-admin/access-extension-requests/:id/reject
export const rejectExtensionRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const requestId = Number(req.params.id);
    if (!requestId) { badRequest(res, "A valid request id is required"); return; }
    const request = await AccessExtensionService.rejectExtensionRequest(
      Number(userData?.userId),
      requestId,
      req.body?.reviewComment
    );
    createSuccess(res, "Extension request rejected", request);
  } catch (error) {
    handleServiceError(res, error);
  }
};
