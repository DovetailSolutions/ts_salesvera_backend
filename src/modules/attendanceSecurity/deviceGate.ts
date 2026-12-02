import { Request, Response, NextFunction } from "express";
import { handleServiceError } from "../shared/handleServiceError";
import { getUserSecurityFlags, checkDeviceSecurity } from "./attendanceSecurity.service";

// ============================================================
// requireTrustedDevice(action) — the punch-in device binding, applied to
// the rest of the mobile app (meetings, sale orders, proforma invoices,
// invoices). Only for users whose admin turned on "Device security"
// (users.isDeviceSecurityRequired); everyone else passes straight through.
//
// The device is read from, in order:
//   1. the "x-device-id" header (plus "x-device-name" / "x-device-type"),
//   2. deviceId / deviceName / deviceType in a JSON body,
//   3. the "did" / "dn" / "dt" claims stamped on the token at /api/login.
// So the mobile app works without changes once the user has logged in again.
//
// From an unrecognized device this creates (once) a device-change request,
// notifies the company admins (in-app + push), and blocks with 403
// DEVICE_CHANGE_PENDING until an admin approves it — exactly like punch-in.
// Runs only on routes mounted under /api (the web app on /admin is never
// gated). Place it after tokenCheck and before any upload middleware, so a blocked
// device never uploads files.
// ============================================================

// Owners/admins approve devices; they're never gated themselves.
const EXEMPT_ROLES = new Set(["user", "admin", "super_admin"]);

const str = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t ? t : undefined;
};

export const requireTrustedDevice =
  (action: string) =>
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      // Mobile app only: some routers are mounted on both /admin (web) and /api.
      if (req.baseUrl !== "/api") return next();
      const u: any = req.userData;
      const userId = Number(u?.userId);
      if (!userId || EXEMPT_ROLES.has(String(u?.role))) return next();

      const flags = await getUserSecurityFlags(userId);
      if (!flags.isDeviceSecurityRequired) return next();

      const body: any = req.body && typeof req.body === "object" ? req.body : {};
      const deviceId = str(req.get("x-device-id")) ?? str(body.deviceId) ?? str(u?.did);
      const deviceName = str(req.get("x-device-name")) ?? str(body.deviceName) ?? str(u?.dn);
      const deviceType = str(req.get("x-device-type")) ?? str(body.deviceType) ?? str(u?.dt);

      const companyId = u?.companyId ? Number(u.companyId) : null;
      await checkDeviceSecurity(
        userId,
        companyId,
        deviceId,
        deviceName,
        deviceType,
        action,
        "Your device couldn't be identified. Please log out and log in again."
      );
      return next();
    } catch (error) {
      handleServiceError(res, error);
    }
  };
