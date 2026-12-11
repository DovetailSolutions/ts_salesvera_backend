import { Router, Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import { createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { generatePasswordOtp, listPasswordOtps } from "./passwordOtp.service";

// ============================================================
// POST /admin|/api/users/:userId/password-otp   → generate a reset code (shown once)
// GET  /admin|/api/users/:userId/password-otp   → last 10 codes for that person
//
// Company owner ("user") and admins only, for employees / managers on their
// team. The employee enters the code on the normal forgot-password OTP
// screen — see passwordOtp.service.ts.
// ============================================================

const router = Router();

const callerOf = (req: Request) => {
  const u = req.userData as JwtPayload;
  return {
    userId: Number((u as any).userId),
    role: String((u as any).role),
    companyId: (u as any).companyId ? Number((u as any).companyId) : null,
  };
};

router.post("/users/:userId/password-otp", tokenCheck, authorizeRoles("admin", "user"), async (req: Request, res: Response) => {
  try {
    const result = await generatePasswordOtp(callerOf(req), Number(req.params.userId));
    createSuccess(res, "Password reset OTP generated", result, 201);
  } catch (error) {
    handleServiceError(res, error);
  }
});

router.get("/users/:userId/password-otp", tokenCheck, authorizeRoles("admin", "user"), async (req: Request, res: Response) => {
  try {
    const result = await listPasswordOtps(callerOf(req), Number(req.params.userId));
    createSuccess(res, "Password OTP history", result);
  } catch (error) {
    handleServiceError(res, error);
  }
});

export default router;
