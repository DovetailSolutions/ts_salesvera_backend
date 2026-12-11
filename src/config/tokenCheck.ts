import { Op, QueryTypes } from "sequelize";
import { Request, Response, NextFunction } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import { User, Company, CompanyManager, CompanyAdmin } from "./dbConnection";
import { JWT_SECRET } from "./env";
import {
  getBlockedTenantStatus,
  inactiveAccessMessage,
  canSignInWhileBlocked,
} from "../modules/subscription/subscriptionLimit.service";
import { gateRequestByPlan } from "../modules/subscription/featureAccess.service";
import { findRootCompanyId, isTeamRootRole } from "../modules/shared/rootCompany";

// Routes still callable while the tenant's subscription is inactive:
// session/profile basics plus the access-request flow. Stored lowercased and
// compared lowercased — see isAccessRouteWhileBlocked.
const ROUTES_ALLOWED_WHILE_BLOCKED = new Set([
  "/admin/getprofile",
  "/admin/updateprofile",
  "/admin/updatepassword",
  "/admin/logout",
  "/admin/access-status",
  "/admin/access-extension-requests",
].map((r) => r.toLowerCase()));

// FIX: this compared the raw URL against a Set holding "/admin/getProfile"
// and "/admin/updateProfile" — capital P. Express matches its own routes
// case-insensitively, so the app calls GET /admin/getprofile (lowercase, see
// the frontend's authApi.getProfile) and that reached this check as a
// lowercase string, which Set.has() then failed to match. The effect: a
// blocked tenant owner was 403'd on getProfile, AuthProvider's boot-time
// fetchAndSyncProfile threw, and the expired-access screen never rendered —
// the owner saw a generic error instead of the one page that let them
// request an extension. Both sides are lowercased now so casing cannot
// silently gate a route again.
const isAccessRouteWhileBlocked = (req: Request) =>
  ROUTES_ALLOWED_WHILE_BLOCKED.has(
    req.originalUrl.split("?")[0].replace(/\/+$/, "").toLowerCase()
  );

declare module "express-serve-static-core" {
  interface Request {
    userData?: string | JwtPayload;
  }
}

interface CustomRequest extends Request {
  userData?: string | JwtPayload;
}

// ── Resolve companyId ──────────────────────────────────────────────────
// Priority: JWT payload → Company table lookup (admin/user) → CompanyManager
// junction (manager) → creator-chain walk to root admin (employee) →
// null (super_admin, or no company found).
export const resolveCompanyId = async (
  id: number,
  role: string,
  decodedCompanyId: number | null
): Promise<number | null> => {
  if (decodedCompanyId) return decodedCompanyId;
  if (role === "super_admin") return null;

  if (role === "admin") {
    const company = await (Company as any).findOne({
      where: { adminId: id },
      attributes: ["id"],
    });
    if (company) return company.id;

    // Fall back to the multi-company junction table (assign-company-admin)
    // for admins who administer a company without being its primary owner.
    const assignment = await (CompanyAdmin as any).findOne({
      where: { adminId: id },
      attributes: ["companyId"],
    });
    return assignment ? assignment.companyId : null;
  }

  if (role === "manager") {
    const assignment = await (CompanyManager as any).findOne({
      where: { managerId: id },
      attributes: ["companyId"],
    });
    return assignment ? assignment.companyId : null;
  }

  if (role === "user") {
    // "user" is a tenant root — resolves by ownership (Company.userId), not
    // by climbing to a creator (a tenant root's creator is super_admin,
    // which has no matching Company row and would always resolve to null).
    const company = await (Company as any).findOne({
      where: { userId: id },
      attributes: ["id"],
      order: [["id", "ASC"]],
    });
    return company ? company.id : null;
  }

  // employee: walk up the creator chain to find the root admin, then
  // resolve their company.
  let currentId = id;
  let rootAdminId: number | null = null;

  while (true) {
    const currentUser = await (User as any).findByPk(currentId, {
      include: [{ model: User, as: "creators", attributes: ["id", "role"], through: { attributes: [] } }],
    });
    const plain = currentUser?.get({ plain: true }) as any;
    const creator = plain?.creators?.[0] || null;

    if (!creator) {
      if (isTeamRootRole(plain?.role)) rootAdminId = currentId;
      break;
    }
    // Stops at the first admin or tenant owner ("user") — see shared/rootCompany.
    if (isTeamRootRole(creator.role)) {
      rootAdminId = creator.id;
      break;
    }
    currentId = creator.id;
  }

  // Primary admin → assigned admin (CompanyAdmin) → tenant owner.
  return findRootCompanyId(rootAdminId);
};

/**
 * Shared JWT auth middleware factory. Verifies the bearer token, loads the
 * user (must be active and have one of `allowedRoles`), and attaches an
 * enriched, server-resolved `req.userData` (never trusting anything the
 * client sends beyond the signed token itself).
 */
// True when the user reset their password after this token was issued
// (users."passwordChangedAt", migration 0062). Compared in whole seconds,
// like the token's iat. Fails open if the column isn't there yet.
const tokenOlderThanPasswordReset = async (userId: number, iat: unknown): Promise<boolean> => {
  if (typeof iat !== "number") return false;
  try {
    const [row] = (await User.sequelize!.query(
      `SELECT "passwordChangedAt" FROM "users" WHERE "id" = :id`,
      { replacements: { id: userId }, type: QueryTypes.SELECT }
    )) as any[];
    if (!row?.passwordChangedAt) return false;
    return iat < Math.floor(new Date(row.passwordChangedAt).getTime() / 1000);
  } catch {
    return false;
  }
};

export const createTokenCheck = (allowedRoles: string[]) => {
  return async (req: CustomRequest, res: Response, next: NextFunction): Promise<any> => {
    try {
      if (
        !req.headers.authorization ||
        !req.headers.authorization.startsWith("Bearer") ||
        !req.headers.authorization.split(" ")[1]
      ) {
        return res.status(401).json({
          code: 401,
          success: false,
          errorMessage: "Please provide bearer token",
        });
      }

      const token = req.headers.authorization.split(" ")[1];

      let decoded: JwtPayload;
      try {
        decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
      } catch (err) {
        return res.status(401).json({
          code: "401",
          success: false,
          message: "Unauthorized — invalid or expired token",
        });
      }

      // FIX: access and refresh tokens were signed identically (see
      // CreateToken in app/middlewear/comman.ts) with nothing distinguishing
      // them, so a refresh token — e.g. the one echoed back in /register's
      // response — worked as a full access token on every protected route
      // for its whole 60-day lifetime. Reject it here explicitly. Tokens
      // signed before this change have no `type` claim at all and are left
      // alone (undefined !== "refresh").
      if ((decoded as any).type === "refresh") {
        return res.status(401).json({
          code: "401",
          success: false,
          message: "Unauthorized — refresh tokens cannot be used as access tokens",
        });
      }

      const rawId = (decoded as any).userId ?? (decoded as any).id;
      const id = Number(rawId);

      const item = (await User.findOne({
        where: {
          id,
          status: "active",
          [Op.or]: allowedRoles.map((role) => ({ role })),
        },
      })) as any;

      if (!item) {
        // Deactivated by an admin: 401 with a clear code so the web app and
        // the mobile app sign out instead of retrying.
        const deactivated = (await User.findOne({ where: { id, status: { [Op.in]: ["deActive", "delete"] } }, attributes: ["id", "status"] })) as any;
        if (deactivated) {
          const removed = deactivated.status === "delete";
          return res.status(401).json({
            code: "401",
            success: false,
            message: removed ? "Your account has been removed. Please contact your company." : "Your account has been deactivated. Please contact your admin.",
            data: { code: removed ? "ACCOUNT_DELETED" : "ACCOUNT_DEACTIVATED" },
          });
        }
        return res.status(403).json({
          code: "403",
          success: false,
          message: "Forbidden — user not found, inactive, or insufficient role",
        });
      }

      // Password was reset (forgot-password / admin OTP) after this token was
      // issued → sign out, like a deactivation.
      if (await tokenOlderThanPasswordReset(id, (decoded as any).iat)) {
        return res.status(401).json({
          code: "401",
          success: false,
          message: "Your password was changed. Please log in again.",
          data: { code: "PASSWORD_CHANGED" },
        });
      }

      // Expired/suspended tenant — checked on every request, not just at
      // login, so already-open sessions lose access too. The owner keeps
      // only the routes needed to see their status and request an extension.
      const blockedStatus = await getBlockedTenantStatus(id, item.role, item.tenantId ?? null);
      if (blockedStatus && !(canSignInWhileBlocked(item.role) && isAccessRouteWhileBlocked(req))) {
        return res.status(403).json({
          code: 403,
          success: false,
          message: inactiveAccessMessage(blockedStatus, item.role),
          data: { code: "SUBSCRIPTION_INACTIVE", status: blockedStatus },
        });
      }

      // Plan gate: routes owned by a Pro/Advance feature or a paid add-on
      // (modules/subscription/planFeatures.ts FEATURE_ROUTES) are refused
      // when the tenant's plan does not include them.
      const planDenied = await gateRequestByPlan(req, { id, role: item.role, tenantId: item.tenantId ?? null });
      if (planDenied) return res.status(403).json(planDenied);

      const decodedCompanyId = (decoded as any).companyId ? Number((decoded as any).companyId) : null;
      const companyId = await resolveCompanyId(id, item.role, decodedCompanyId);

      req.userData = {
        ...decoded,
        userId: id,
        role: item.role,
        companyId,
      };

      return next();
    } catch (error) {
      console.error("tokenCheck error:", error);
      return res.status(500).json({
        code: "500",
        success: false,
        message: "Internal server error",
      });
    }
  };
};

/**
 * Like createTokenCheck, but never rejects the request for a missing/invalid
 * token — it just leaves req.userData unset and calls next(). Exists solely
 * for /admin/register: role "super_admin" must remain callable with no
 * token at all (there's no seed script — the very first super_admin has
 * always been created through this exact endpoint, before any JWT can
 * exist), while every other role requires a real, hierarchy-checked caller.
 * That role-dependent branching happens in auth.service.ts's register(),
 * using req.userData when present — this middleware only ever *populates*
 * it opportunistically, it never enforces anything itself.
 */
export const optionalTokenCheck = async (
  req: CustomRequest,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer") || !authHeader.split(" ")[1]) {
      return next();
    }

    const token = authHeader.split(" ")[1];
    let decoded: JwtPayload;
    try {
      decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
    } catch {
      return next();
    }

    // Same refresh-token rejection createTokenCheck applies above, which
    // this path was missing: CreateToken signs access AND refresh with the
    // one JWT_SECRET and only a `type` claim tells them apart, so without
    // this a 60-day refresh token — the very one /register echoes back in
    // its own response — authenticated the caller as the creating user on
    // this route. Degrades the way the rest of this middleware does (carry
    // on unauthenticated) rather than 401-ing, so an anonymous self-signup
    // is unaffected. Legacy tokens predating the `type` claim are left
    // alone (undefined !== "refresh").
    if ((decoded as any).type === "refresh") {
      return next();
    }

    const rawId = (decoded as any).userId ?? (decoded as any).id;
    const id = Number(rawId);

    const item = (await User.findOne({ where: { id, status: "active" } })) as any;
    if (!item) return next();

    const decodedCompanyId = (decoded as any).companyId ? Number((decoded as any).companyId) : null;
    const companyId = await resolveCompanyId(id, item.role, decodedCompanyId);

    req.userData = { ...decoded, userId: id, role: item.role, companyId };
    return next();
  } catch (error) {
    console.error("optionalTokenCheck error:", error);
    return next();
  }
};
