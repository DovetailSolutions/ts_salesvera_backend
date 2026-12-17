import * as PasswordOtp from "../passwordOtp/passwordOtp.service";
import bcrypt from "bcrypt";
import { ServiceError } from "../shared/serviceError";
import * as Middleware from "../../app/middlewear/comman";
import { sendEmail, forgotpassword } from "../../config/email";
import { User, CompanyManager, Branch, Department } from "../../config/dbConnection";
import { getAllChildUserIds } from "../shared/userHierarchy";
import { resolveDefaultBranchAndShift } from "../shared/companyAccess";
import { resolveCompanyId } from "../../config/tokenCheck";
import { SpacesFile } from "../../config/spaces";
import * as AuthRepo from "./auth.repository";
import * as SubscriptionLimit from "../subscription/subscriptionLimit.service";
import * as SubscriptionRepo from "../subscription/subscription.repository";
import * as SetupTracking from "../setupTracking/setupTracking.service";
import { issueAccessToken, issueRefreshToken } from "./webToken.service";
import { createSession, rotateSession, revokeSession, revokeAllSessionsForUser } from "./refreshSession.service";
import { userHasPermission } from "../../config/checkPermission";
import { getJobPersonalDetails } from "../shared/jobPersonalDetails";
import { buildCelebrations } from "../birthday/celebrationInfo";
import { leadsEnabledOrFalse } from "../lead/lead.access";
import { parseJoiningDate, saveJoiningDate } from "../employeeProfile/joiningDate";
import { getTallyBranchLock } from "../shared/tallyBranchLock";

// ============================================================
// Auth service — validation + orchestration. Byte-for-byte port of the
// previous Register/Login/Logout/GetProfile/UpdateProfile/UpdatePassword/
// forgotPassword/verifyOtp/changePassword controller bodies in admin.ts.
// ============================================================

const UNIQUE_ROLES = ["super_admin"];

// Roles a caller is allowed to register an account as — mirrors
// ASSIGNABLE_ROLES in permission.ts. "super_admin" isn't a key here: it's
// handled as a standalone bootstrap case below (no caller required at all).
const REGISTER_ALLOWED_ROLES: Record<string, string[]> = {
  super_admin: ["user", "admin", "manager", "employee"],
  user: ["admin", "manager", "employee"],
  admin: ["manager", "employee"],
  manager: ["employee"],
};

export const register = async (body: any, callerData?: { userId?: number | string; role?: string }) => {
  const { email, password, firstName, lastName, phone, dob, role, createdBy, permissionIds, branchId, shiftId, departmentId } = body;

  const requiredFields: Record<string, any> = { email, password, firstName, lastName, phone, dob, role };
  for (const key in requiredFields) {
    if (!requiredFields[key]) throw new ServiceError(`${key} is required`);
  }
  // Checked before anything is created; defaults to today when left out.
  const dateOfJoining = parseJoiningDate(body.dateOfJoining);

  // ── Authorization ────────────────────────────────────────────────────
  // FIX: this endpoint previously trusted role/createdBy straight from the
  // request body with zero verification of the caller — anyone could POST
  // role:"admin" with an arbitrary createdBy and get an account that
  // auto-inherits that creator's permissions (see below). "super_admin" is
  // the sole exception: there's no seed script, so the very first
  // super_admin has only ever been created through this same endpoint,
  // before any JWT could exist — UNIQUE_ROLES below still caps it at one.
  const callerRole = callerData?.role;
  const callerId = callerData?.userId ? Number(callerData.userId) : null;

  if (role !== "super_admin") {
    if (!callerRole || !callerId || !(REGISTER_ALLOWED_ROLES[callerRole] || []).includes(role)) {
      throw new ServiceError(
        callerRole
          ? `${callerRole} is not authorized to register a '${role}' account`
          : "Authentication is required to register this account"
      );
    }

    // Admin-configurable, per-manager: a manager's ability to add sale
    // persons is otherwise unconditional (REGISTER_ALLOWED_ROLES above), so
    // this only tightens the "manager creating employee" path — every
    // other caller (admin/super_admin/user) is completely unaffected.
    // Managers created before this shipped are backfilled with this grant
    // in seedPermissions.ts so nobody loses access on deploy.
    if (callerRole === "manager" && role === "employee") {
      const allowed = await userHasPermission(callerId, callerRole, "employee", "create");
      if (!allowed) {
        throw new ServiceError("You do not have permission to add a Sale Person. Contact your admin.", 403);
      }
    }
  }

  let primaryCreatorId = Array.isArray(createdBy)
    ? Number(createdBy[0])
    : createdBy
    ? Number(createdBy)
    : undefined;

  // createdBy (when supplied) must be the caller themself or one of their
  // own subordinates — otherwise a caller could attribute the new account
  // to an arbitrary user in a completely different tenant.
  //
  // Deliberately the UNSCOPED hierarchy (not getCompanyScopedChildUserIds):
  // this gates who may CREATE/LINK an account, not what team data anyone can
  // see. An admin/manager assigned to several companies legitimately creates
  // staff under a subordinate of any of their own companies, and the branch/
  // shift defaults below are resolved from the CREATOR's company (not the
  // caller's active token company) anyway — narrowing this to the token's
  // company would reject that supported flow without closing any cross-tenant
  // hole, since the subordinate must still be inside the caller's own tree.
  if (role !== "super_admin" && primaryCreatorId && !isNaN(primaryCreatorId) && primaryCreatorId !== callerId) {
    const childIds = await getAllChildUserIds(callerId!);
    if (!childIds.includes(primaryCreatorId)) {
      throw new ServiceError("createdBy must be yourself or one of your own team members");
    }
  }

  // Every non-super_admin role needs SOME creator to hang off (tenantId +
  // the createdBy hierarchy both depend on it) — default to self-authorship
  // when the caller omitted createdBy entirely, instead of silently
  // producing an orphaned account with no tenantId and no creator link.
  if (role !== "super_admin" && (primaryCreatorId === undefined || isNaN(primaryCreatorId)) && callerId) {
    primaryCreatorId = callerId;
  }

  // ── Resolve tenantId for the new user ──────────────────────────────
  // super_admin / standalone user creation: no tenantId yet (set after create)
  // All other roles inherit tenantId from their creator's tree
  let resolvedTenantId: number | null = null;
  let creator: any = null;

  if (primaryCreatorId && !isNaN(primaryCreatorId) && role !== "super_admin") {
    creator = await AuthRepo.findUserById(primaryCreatorId, ["id", "role", "tenantId"]);

    if (creator) {
      if (creator.role === "user") {
        resolvedTenantId = creator.id;
      } else if (creator.tenantId) {
        resolvedTenantId = creator.tenantId;
      }
    }
  }

  // FIX: subscriptionLimit.service.ts's assertCanCreate/getUsageSummary
  // have existed since migration 0021 but were never actually called from
  // anywhere — every tenant could create unlimited admins/managers/
  // employees regardless of their plan's configured limits, with zero
  // enforcement (not even a frontend check). Wired in here at the one
  // place every admin/manager/employee account is actually created,
  // against resolvedTenantId (the same tenant whose Subscription snapshot
  // holds the limit) — never a client-supplied id. super_admin/user
  // creation is unrestricted (a "user" IS the tenant a subscription
  // belongs to, not a resource counted against one).
  // This early call stays purely so a limit-reached caller gets a clean
  // error BEFORE the email/role/branch validation work below. It is NOT the
  // enforcement point on its own — two concurrent requests can both pass
  // it. The authoritative re-check happens under a per-tenant advisory lock
  // at the actual insert (withCreationLimitLock, further down).
  const isLimitedRole = role === "admin" || role === "manager" || role === "employee";
  if (isLimitedRole) {
    await SubscriptionLimit.assertCanCreate(role, resolvedTenantId);
  }

  // Check if user with same email exists — scoped to tenant.
  // super_admin and user (tenant roots) are globally unique; admin/manager/
  // employee are unique only within their tenant.
  const emailCheckTenantId = role === "super_admin" || role === "user" ? null : resolvedTenantId;
  const isExist = await Middleware.FindByEmailInTenant(User, email, emailCheckTenantId);
  if (isExist) throw new ServiceError("Email already exists");

  // Check role — admin/super_admin only once in DB
  if (UNIQUE_ROLES.includes(role)) {
    const existing = await Middleware.findByRole(User, role);
    if (existing) throw new ServiceError(`${role} already exists. Only one ${role} can be created.`);
  }

  let resolvedBranchId =
    branchId !== undefined && branchId !== null && branchId !== "" && !isNaN(Number(branchId))
      ? Number(branchId)
      : null;

  let resolvedShiftId =
    shiftId !== undefined && shiftId !== null && shiftId !== "" && !isNaN(Number(shiftId))
      ? Number(shiftId)
      : null;

  let resolvedDepartmentId =
    departmentId !== undefined && departmentId !== null && departmentId !== "" && !isNaN(Number(departmentId))
      ? Number(departmentId)
      : null;

  // Resolved once whenever there's a creator — used for the branch/shift/
  // department defaulting and validation below AND to link a new manager
  // into the CompanyManager junction table (see FIX further down), not just
  // when branch/shift defaulting happens to be needed.
  const creatorCompanyId: number | null = creator
    ? await resolveCompanyId(creator.id, creator.role, null)
    : null;

  // FIX: an explicitly-supplied branchId/departmentId was never checked
  // against the caller's own company — the same cross-tenant hole
  // assignEmployeeShift used to have (see the FIX note there). Reject
  // outright if either belongs to (or exists in) a different company than
  // the caller's, instead of silently stamping the new user with it.
  if (resolvedBranchId !== null) {
    const branch = await Branch.findByPk(resolvedBranchId);
    if (!branch || (creatorCompanyId && Number((branch as any).companyId) !== creatorCompanyId)) {
      throw new ServiceError("Branch not found");
    }
  }
  if (resolvedDepartmentId !== null) {
    const department = await Department.findByPk(resolvedDepartmentId);
    if (!department || (creatorCompanyId && Number((department as any).companyId) !== creatorCompanyId)) {
      throw new ServiceError("Department not found");
    }
  }

  // No branch/shift explicitly given — default to the company's main branch
  // (its first-ever registered branch) and its first-ever registered shift,
  // resolved via the creator's own company, instead of leaving this employee
  // unassigned. Silently no-ops (stays null) if the company has neither yet
  // (e.g. this is the very first user created, before Step 1/3 have run) or
  // no company context is resolvable at all.
  //
  // FIX: this unconditionally applied to a new "admin" too — but when a
  // "user" (tenant owner) registers a brand-new admin (Company Registration
  // wizard's Step 1, always BEFORE that admin's own company/branch exist in
  // Step 2), creatorCompanyId is the OWNER's currently-ACTIVE company (one
  // of their existing, unrelated companies), not any company this new admin
  // will ever belong to. Stamping the new admin with that other company's
  // branchId/shiftId corrupted collectUserCompanyIds' company-membership
  // signal for them (branchId said "old company", Company.adminId said "new
  // company" once addcompany ran) — which showed the new admin (and their
  // whole team) under BOTH companies in the owner's User Management list
  // regardless of which was selected via the switcher. A brand-new admin
  // genuinely has no branch/shift to default to yet; leave both null until
  // their own company's Step 2/3 create real ones.
  const skipBranchShiftDefault = role === "admin" && creator?.role === "user";
  if ((resolvedBranchId === null || resolvedShiftId === null) && creatorCompanyId && !skipBranchShiftDefault) {
    const defaults = await resolveDefaultBranchAndShift(creatorCompanyId);
    if (resolvedBranchId === null) resolvedBranchId = defaults.branchId;
    if (resolvedShiftId === null) resolvedShiftId = defaults.shiftId;
  }

  const obj: any = {
    email,
    password,
    firstName,
    lastName,
    phone,
    dob,
    role,
    tenantId: resolvedTenantId,
    branchId: resolvedBranchId,
    shiftId: resolvedShiftId,
    departmentId: resolvedDepartmentId,
    ...(primaryCreatorId && !isNaN(primaryCreatorId) ? { createdBy: primaryCreatorId } : {}),
  };
  // Counting and inserting are serialized per tenant here so a burst of
  // concurrent hires cannot slip past the limit between the count and the
  // insert (see withCreationLimitLock). Unlimited/untenanted creation
  // (super_admin, a new tenant owner) passes a null tenant and takes no
  // lock, behaving exactly as before.
  const item = await SubscriptionLimit.withCreationLimitLock(
    role as any,
    isLimitedRole ? resolvedTenantId : null,
    () => AuthRepo.createUser(obj)
  );

  // Date of joining (admin / manager / employee) — today when not given.
  // Best-effort like the bookkeeping below: never fail a registration that
  // already succeeded; the date can still be set from the employee profile.
  try {
    await saveJoiningDate({
      userId: item.getDataValue("id") as number,
      role,
      dateOfJoining,
      companyId: skipBranchShiftDefault ? null : creatorCompanyId,
      createdBy: callerId,
    });
  } catch (e) {
    console.error("Failed to save date of joining for new user:", e);
  }

  // If this is a tenant root (user role created by super_admin), point tenantId at self
  if (role === "user" && !resolvedTenantId) {
    await item.update({ tenantId: item.getDataValue("id") });

    // FIX: brand-new tenants got NO Subscription row at all (confirmed
    // against the live database: every existing "user"-role account had
    // zero subscription rows before migration 0029's backfill) — the
    // system was modeled and seeded with plans (0021) but nothing ever
    // actually enrolled a tenant onto one. Now that assertCanCreate above
    // is wired into admin/manager/employee creation, a tenant with no
    // subscription row would get "no active subscription" on their very
    // first hire. Start every new signup on the real seeded trial plan —
    // existing tenants are grandfathered onto an unlimited, non-expiring
    // row by that same migration, so this only changes behavior for
    // accounts created from here on.
    try {
      const trialPlan = await SubscriptionRepo.findTrialPlan();
      if (trialPlan) {
        const trialDays = (trialPlan as any).trialDays ?? 90;
        const startDate = new Date();
        const endDate = new Date(startDate.getTime() + trialDays * 24 * 60 * 60 * 1000);
        await SubscriptionRepo.createSubscription({
          userId: item.getDataValue("id"),
          planId: (trialPlan as any).id,
          status: "TRIALING",
          startDate,
          endDate,
          maxAdmins: (trialPlan as any).maxAdmins,
          maxCompanies: (trialPlan as any).maxCompanies,
          maxManagers: (trialPlan as any).maxManagers,
          maxEmployees: (trialPlan as any).maxEmployees,
        });
      }
    } catch (e) {
      // Never block tenant registration over subscription bookkeeping —
      // same "best-effort, never block" philosophy as SetupTracking below.
      console.error("Failed to create trial subscription for new tenant:", e);
    }
  }

  if (role === "employee" || role === "manager" || role === "admin" || role === "user") {
    // Uses the same resolved primaryCreatorId as obj.createdBy above (which
    // may be the self-authorship default, not just the raw request body) —
    // previously this checked the raw createdBy field, so an omitted
    // createdBy left User.createdBy set but the UserCreators join-table
    // link missing, which is what the hierarchy walks actually use.
    const ids = Array.isArray(createdBy)
      ? createdBy.map((id: any) => Number(id)).filter((id) => !isNaN(id))
      : primaryCreatorId !== undefined && !isNaN(primaryCreatorId)
      ? [primaryCreatorId]
      : [];

    if (ids.length > 0) {
      await (item as any).setCreators(ids);
    }

    // When a new admin is created by a user, inherit that user's permissions
    if (role === "admin" && ids.length > 0) {
      const newAdminId = item.getDataValue("id") as number;
      for (const creatorId of ids) {
        const creator = await AuthRepo.findUserByRoleAndId(creatorId, "user");
        if (!creator) continue;

        const creatorPerms = await AuthRepo.findUserPermissionsForUser(creatorId);

        if (creatorPerms.length > 0) {
          await Promise.all(
            creatorPerms.map((p: any) =>
              AuthRepo.grantPermission({
                userId: newAdminId,
                permissionId: p.permissionId,
                companyId: null,
                grantedBy: creatorId,
              })
            )
          );
        }
      }
    }
  }

  // When super_admin creates a user (role="user"), assign permissions immediately if provided
  if (role === "user" && Array.isArray(permissionIds) && permissionIds.length > 0 && createdBy) {
    const granterId = Number(createdBy);
    const granterUser = await AuthRepo.findUserByRoleAndId(granterId, "super_admin");

    if (granterUser) {
      const newUserId = item.getDataValue("id") as number;
      const validPerms = await AuthRepo.findPermissionsByIds(permissionIds);

      await Promise.all(
        validPerms.map((p: any) =>
          AuthRepo.grantPermission({
            userId: newUserId,
            permissionId: p.id,
            companyId: null,
            grantedBy: granterId,
          })
        )
      );
    }
  }

  // FIX (ATT-003 root cause): a newly-registered manager was never linked to
  // their company via the CompanyManager junction table — admins get linked
  // via Company.adminId (set when their company is registered), but managers
  // have no equivalent direct FK and nothing here ever created this row.
  // Both login()'s companyId resolution and every subsequent request's
  // resolveCompanyId (config/tokenCheck.ts) only ever check this same
  // junction table for a manager, so without it a manager's JWT/req.userData
  // permanently had no companyId — breaking every company-scoped endpoint
  // for them (e.g. GET /admin/user-leave's "no company context in token").
  if (role === "manager" && creatorCompanyId) {
    await (CompanyManager as any).findOrCreate({
      where: { companyId: creatorCompanyId, managerId: item.getDataValue("id") },
      defaults: { companyId: creatorCompanyId, managerId: item.getDataValue("id") },
    });
  }

  // Setup Tracking: best-effort audit trail — never block registration.
  try {
    await SetupTracking.recordUserCreated({
      newUserId: item.getDataValue("id") as number,
      newUserRole: role,
      newUserTenantId: (item.getDataValue("tenantId") as number | null) ?? resolvedTenantId,
      actorId: callerId,
      actorRole: callerRole ?? null,
      companyId: creatorCompanyId,
    });
  } catch (e) {
    console.error("setupTracking.recordUserCreated failed:", e);
  }

  const { accessToken, refreshToken } = Middleware.CreateToken(
    String(item.getDataValue("id")),
    String(item.getDataValue("role"))
  );
  await item.update({ refreshToken });

  // Email login credentials in the background (no await — don't block registration)
  sendEmail("Welcome to SalesVera - Your Login Credentials", password, email, firstName, lastName).catch((err) =>
    console.error(`Failed to send credentials email to ${email}:`, err)
  );

  // FIX: `item` was returned as the raw Sequelize instance, which serializes
  // every column straight into the HTTP response — including the bcrypt
  // password hash and the refreshToken just set above (itself a fully-usable
  // credential on its own, see CreateToken/tokenCheck), handed to whoever
  // created this account (not the account itself). Strip before returning.
  const { password: _pw, refreshToken: _rt, otp: _otp, otpExpiry: _otpExp, ...safeItem } =
    item.get({ plain: true }) as any;

  return { item: safeItem, accessToken, role };
};

// Shared by login() and refresh() — resolving which company a token should
// be scoped to is identical in both cases: role-based default lookup, then
// restore the user's last active company (persisted at logout AND at
// company-switch, see company.service.ts's switchCompany) if they still
// have access to it. Pulling this into refresh() specifically matters now
// that access tokens are short-lived (15m default, was 30d) — without it,
// a company switch would silently revert on the very next background
// refresh instead of surviving for most of a 30-day session.
export const resolveLoginCompanyId = async (
  userId: number,
  userRole: string,
  lastLoginCompanyId: number | null
): Promise<number | null> => {
  let companyId: number | null = null;

  if (userRole === "admin") {
    const company = await AuthRepo.findCompanyByAdminId(userId);
    companyId = company ? company.id : null;
    // Fall back to the multi-company junction table if this admin isn't the
    // single primary owner (Company.adminId) of any company, but has been
    // assigned to one or more companies via assign-company-admin.
    if (!companyId) {
      const assignment = await AuthRepo.findCompanyAdminAssignment(userId);
      companyId = assignment ? assignment.companyId : null;
    }
  } else if (userRole === "manager") {
    const assignment = await AuthRepo.findCompanyManagerAssignment(userId);
    companyId = assignment ? assignment.companyId : null;
  } else if (userRole === "user") {
    const company = await AuthRepo.findCompanyByUserId(userId);
    companyId = company ? company.id : null;
  } else if (userRole === "employee") {
    // FIX: this branch was missing entirely — a employee with no
    // UserPermission rows yet (e.g. freshly registered, before any
    // permission was explicitly delegated to them) fell straight through to
    // the Priority 2 fallback below, which also comes up empty with no
    // permissions to look up, leaving companyId null on both login AND
    // every subsequent /admin/refreshtoken (resolveLoginCompanyId is used
    // by both). tokenCheck.ts's resolveCompanyId already implements the
    // correct resolution for this role (walk the creator chain up to the
    // root admin, then that admin's company) and silently papers over the
    // gap on every individual request since a null/falsy JWT companyId
    // makes it recompute from scratch — but the login/refresh RESPONSE
    // itself still incorrectly reported companyId: null. Reuse the same,
    // already-correct resolver instead of duplicating its logic.
    companyId = await resolveCompanyId(userId, "employee", null);
  }

  // Priority 2: Fallback — find ANY company where this user has assigned permissions
  if (!companyId && userRole !== "super_admin" && userRole !== "user") {
    const firstPermission = await AuthRepo.findFirstUserPermissionCompany(userId);
    companyId = firstPermission ? firstPermission.companyId : null;
  }

  // ── Restore last active company (from previous logout/switch), if still accessible ──
  if (
    lastLoginCompanyId &&
    (userRole === "admin" || userRole === "manager" || userRole === "employee" || userRole === "user")
  ) {
    let hasAccess = false;

    if (userRole === "admin") {
      const company = await AuthRepo.findCompanyByIdAndAdmin(lastLoginCompanyId, userId);
      hasAccess = !!company;
      if (!hasAccess) {
        const assignment = await AuthRepo.findCompanyAdminAssignmentFor(lastLoginCompanyId, userId);
        hasAccess = !!assignment;
      }
    } else if (userRole === "manager") {
      const assignment = await AuthRepo.findCompanyManagerAssignmentFor(lastLoginCompanyId, userId);
      hasAccess = !!assignment;
    } else if (userRole === "employee") {
      const company = await AuthRepo.findCompanyByIdAndManagerOwner(lastLoginCompanyId, userId);
      hasAccess = !!company;
    } else if (userRole === "user") {
      const company = await AuthRepo.findCompanyByIdAndUserOwner(lastLoginCompanyId, userId);
      hasAccess = !!company;
    }

    if (hasAccess) companyId = lastLoginCompanyId;
  }

  return companyId;
};

export const login = async (body: any, meta: { deviceId?: string | null; userAgent?: string | null; ipAddress?: string | null } = {}) => {
  const { email, password, tenantId, deviceType } = body || {};

  if (!email || !password) throw new ServiceError("Email and password are required");

  const loginTenantId = tenantId ? Number(tenantId) : null;
  const user = await Middleware.FindByEmailInTenant(User, email, loginTenantId);
  if (!user) throw new ServiceError("Invalid email or password");

  const allowedRoles = ["admin", "manager", "super_admin", "user", "employee", "sales_person"];
  const userRole = user.get("role") as string;

  if (!allowedRoles.includes(userRole)) {
    throw new ServiceError("Access restricted. Invalid user role.");
  }

  // Exe (desktop) login is admin-only; web login is unrestricted (within allowedRoles)
  if (deviceType === "exe" && userRole !== "admin") {
    throw new ServiceError("Only admin can login from the desktop application");
  }

  const hashedPassword = user.get("password") as string;
  const isPasswordValid = await bcrypt.compare(password, hashedPassword);
  if (!isPasswordValid) throw new ServiceError("Invalid email or password");

  // Deactivated (or deleted) accounts can't sign in.
  const accountStatus = user.get("status") as string | undefined;
  if (accountStatus === "deActive") {
    throw new ServiceError("Your account has been deactivated. Please contact your admin.", 403, { code: "ACCOUNT_DEACTIVATED" });
  }
  if (accountStatus && accountStatus !== "active") throw new ServiceError("Invalid email or password");

  const userId = user.get("id") as number;

  // Expired/suspended tenant. The owner ("user") AND the tenant's admins may
  // still sign in — tokenCheck then confines them to the access-request
  // routes, so they land on the expired screen and can ask Super Admin for an
  // extension or a higher limit. Manager/employee are locked out at login:
  // they cannot file a request, so there is nothing for them to sign in to.
  // (Previously admin was refused here, which meant an admin of an expired
  // tenant got a login error and had no way to request anything, even though
  // the request endpoints accept them.)
  const accessBlockedStatus = await SubscriptionLimit.getBlockedTenantStatus(
    userId,
    userRole,
    (user.get("tenantId") as number | null) ?? null
  );
  if (accessBlockedStatus && !SubscriptionLimit.canSignInWhileBlocked(userRole)) {
    throw new ServiceError(SubscriptionLimit.inactiveAccessMessage(accessBlockedStatus), 403, {
      code: "SUBSCRIPTION_INACTIVE",
      status: accessBlockedStatus,
    });
  }

  const lastLoginCompanyId = user.get("lastLoginCompanyId") as number | null;
  const companyId = await resolveLoginCompanyId(userId, userRole, lastLoginCompanyId);

  // Web login cookie flow (see webToken.service.ts / refreshSession.service.ts)
  // — separate token issuance and storage from Middleware.CreateToken's
  // legacy both-in-JSON, plaintext-in-users-table mechanism, which mobile's
  // /api/login keeps using unmodified. The refresh token is returned here
  // (not stripped) so the controller can set it as the HttpOnly cookie —
  // it must never reach the JSON response the browser's JS can read.
  const accessToken = issueAccessToken({ userId, role: userRole, companyId });
  const { token: refreshToken, expiresAt } = issueRefreshToken({ userId, role: userRole, companyId });
  await createSession(userId, refreshToken, expiresAt, meta);

  // ── Fetch Permissions for the Login Response ─────────────────────
  let permissions: string[] = [];
  if (userRole === "super_admin" || userRole === "user") {
    const all = await AuthRepo.findAllPermissions();
    permissions = all.map((p: any) => `${p.module}:${p.action}`);
  } else if (userRole === "admin" && companyId) {
    const all = await AuthRepo.findAllPermissions();
    permissions = all.map((p: any) => `${p.module}:${p.action}`);
  } else {
    const records = await AuthRepo.findUserPermissionsWithPermission(userId);
    permissions = records.map((r: any) => `${r.permission.module}:${r.permission.action}`);
  }

  return {
    accessToken,
    refreshToken,
    companyId,
    user: {
      id: user.get("id"),
      firstName: user.get("firstName"),
      lastName: user.get("lastName"),
      email: user.get("email"),
      role: userRole,
      tallyGuid: user.get("tallyGuid") || null,
      tallyName: user.get("tallyName") || null,
      tallyStartDate: user.get("tallyStartDate") || null,
    },
    permissions,
    accessBlockedStatus,
  };
};

export const logout = async (userId: number, body: any, refreshCookieToken?: string | null) => {
  const { lastLoginCompanyId } = body || {};

  // Frontend sends {} when the user has no active company context yet — nothing to persist.
  if (lastLoginCompanyId !== undefined) {
    await AuthRepo.updateUserFields(userId, {
      lastLoginCompanyId: lastLoginCompanyId === null ? null : Number(lastLoginCompanyId),
    });
  }

  // Backend-side invalidation — the frontend clearing its in-memory access
  // token isn't enough on its own; the refresh session must actually be
  // revoked so the cookie can't silently mint a new access token later
  // (e.g. from a second tab, or if the cookie is stolen after logout).
  if (refreshCookieToken) {
    await revokeSession(refreshCookieToken);
  }
};

// POST /admin/refreshtoken — see auth.routes.ts. Validates the refresh
// cookie's JWT signature/expiry, then rotates its DB session (see
// refreshSession.service.ts's rotateSession: revokes the presented token,
// issues + stores a new one) and mints a fresh short-lived access token.
export const refresh = async (
  refreshCookieToken: string | undefined,
  meta: { deviceId?: string | null; userAgent?: string | null; ipAddress?: string | null } = {}
) => {
  if (!refreshCookieToken) {
    throw new ServiceError("Authentication session expired", 401, { code: "REFRESH_MISSING" });
  }

  const { verifyRefreshTokenSignature } = await import("./webToken.service");
  const decoded = verifyRefreshTokenSignature(refreshCookieToken);
  if (!decoded) {
    throw new ServiceError("Authentication session expired", 401, { code: "REFRESH_INVALID" });
  }

  const userRow = await AuthRepo.findUserById(decoded.userId);
  if (!userRow || userRow.get("status") !== "active") {
    throw new ServiceError("Authentication session expired", 401, { code: "REFRESH_USER_INVALID" });
  }
  const role = userRow.get("role") as string;
  // Same tenant-access gate as login — otherwise a session opened before
  // the tenant expired would keep refreshing for its full lifetime.
  const accessBlockedStatus = await SubscriptionLimit.getBlockedTenantStatus(
    decoded.userId,
    role,
    (userRow.get("tenantId") as number | null) ?? null
  );
  if (accessBlockedStatus && !SubscriptionLimit.canSignInWhileBlocked(role)) {
    await revokeSession(refreshCookieToken);
    throw new ServiceError(SubscriptionLimit.inactiveAccessMessage(accessBlockedStatus), 401, {
      code: "SUBSCRIPTION_INACTIVE",
      status: accessBlockedStatus,
    });
  }
  const lastLoginCompanyId = userRow.get("lastLoginCompanyId") as number | null;
  const companyId = await resolveLoginCompanyId(decoded.userId, role, lastLoginCompanyId);

  const { token: newRefreshToken, expiresAt } = issueRefreshToken({ userId: decoded.userId, role, companyId });
  const { session } = await rotateSession(refreshCookieToken, newRefreshToken, expiresAt, meta);
  const accessToken = issueAccessToken({ userId: decoded.userId, role, companyId });

  return { accessToken, refreshToken: newRefreshToken, sessionId: session.id };
};

// Revokes every refresh session for a user — for a future "log out of all
// devices" action, or to call from a password-change flow so old sessions
// can't outlive a credential rotation. Not wired into any route yet.
export const logoutAllSessions = async (userId: number) => {
  await revokeAllSessionsForUser(userId);
};

export const getProfile = async (userId: number, role: string, companyId: number | undefined) => {
  const user = await AuthRepo.findUserWithProfileIncludes(Number(userId), role, role !== "manager");

  // Attach the ACTIVE company (from the verified JWT's companyId, already
  // correctly resolved at login/refresh by resolveLoginCompanyId — including
  // its lastLoginCompanyId-aware "user" and junction-table-assigned "admin"
  // cases) onto user.company.
  //
  // FIX: this override used to run for role === "manager" only. Every other
  // role relied solely on the static User.hasOne(Company, { foreignKey:
  // "adminId" }) association (dbConnection.ts) baked into
  // findUserWithProfileIncludes above — which can only ever match a company
  // where this exact user is its primary adminId. That association can
  // NEVER match a "user" role: a tenant owner (companies.userId) is never a
  // company's own adminId (that FK names a separate admin account), so
  // user.company came back completely empty for every "user"-role account —
  // not just its working-day count: companyWorkingDays, departments,
  // shifts, leave types and holidays all silently fell back to the
  // frontend's empty defaults (e.g. Settings > Departments showing
  // "Inheriting company-wide working days (0 days)") even though the real,
  // correctly-configured company existed in the database. It also missed an
  // "admin" who only has access to a company via the assign-company-admin
  // junction table rather than being its primary adminId. Both cases are
  // exactly what resolveLoginCompanyId already computes correctly into the
  // JWT's companyId — reuse that here the same way the manager branch
  // already did, instead of trusting the narrower static association.
  if ((role === "manager" || role === "admin" || role === "user") && companyId) {
    const activeCompany = await AuthRepo.findCompanyWithFullDetail(Number(companyId));
    if (user && activeCompany) {
      (user as any).dataValues.company = activeCompany;
    }
  } else if (role === "employee" && companyId && user) {
    // Employees on the web got no company at all (the adminId association
    // never matches them), so the web sale order form had no company name,
    // bank or branch and could not be submitted. Give them the same view the
    // mobile GET /api/getprofile gives (controller/user.ts GetProfile):
    // branches only when the admin allowed it (canViewAllBranches), and only
    // the main branch when the company is connected to Tally.
    const activeCompany: any = await AuthRepo.findCompanyWithFullDetail(Number(companyId));
    if (activeCompany) {
      const company: any = activeCompany.get({ plain: true });
      const lock = await getTallyBranchLock(Number(companyId));
      if (lock?.tallyConnected) {
        company.branches = lock.mainBranch ? (company.branches || []).filter((b: any) => Number(b.id) === lock.mainBranch!.id) : [];
        company.branchListMode = "tally_main_branch";
      } else if ((user as any).canViewAllBranches) {
        company.branchListMode = "all";
      } else {
        delete company.branches;
        company.branchListMode = "hidden";
      }
      (user as any).dataValues.company = company;
    }
  }

  // FIX: `user` serialized every column of the User model into the response
  // — including the caller's own bcrypt password hash and their live
  // refreshToken (a fully-usable credential on its own, see CreateToken/
  // tokenCheck) — on every single profile fetch (this fires on every page
  // load via AuthProvider.fetchAndSyncProfile). Strip before returning.
  if (user) {
    delete (user as any).dataValues.password;
    delete (user as any).dataValues.refreshToken;
    delete (user as any).dataValues.otp;
    delete (user as any).dataValues.otpExpiry;
    Object.assign((user as any).dataValues, await getJobPersonalDetails(Number(userId)));
    // Birthday + work anniversary (next date, days left, isToday).
    (user as any).dataValues.celebrations = buildCelebrations(
      (user as any).dataValues.dob,
      (user as any).dataValues.dateOfJoining
    );
    // Leads module switch (admin sets it per employee) — false until enabled.
    (user as any).dataValues.leadsEnabled = await leadsEnabledOrFalse(Number(userId));
  }

  const permissions: string[] = [];
  const matrix: Record<string, Record<string, boolean>> = {};

  if (role === "super_admin" || role === "user") {
    const all = await AuthRepo.findAllPermissions(true);
    for (const p of all as any[]) {
      if (!matrix[p.module]) matrix[p.module] = {};
      matrix[p.module][p.action] = true;
      permissions.push(`${p.module}:${p.action}`);
    }
  } else {
    const records = await AuthRepo.findUserPermissionsWithPermission(Number(userId));
    for (const r of records as any[]) {
      const { module, action } = r.permission;
      if (!matrix[module]) matrix[module] = {};
      matrix[module][action] = true;
      permissions.push(`${module}:${action}`);
    }
  }

  // Lets the frontend confine an expired tenant's owner to the
  // Subscription & Access screen (see ProtectedRoute.jsx).
  const accessBlockedStatus = await SubscriptionLimit.getBlockedTenantStatus(Number(userId), role);

  return { user, permissions, matrix, accessBlockedStatus };
};

export const updateProfile = async (userId: number, body: any, file: SpacesFile | undefined) => {
  const ALLOWED_FIELDS = ["firstName", "lastName", "phone", "dob", "tallyGuid", "tallyName", "tallyStartDate","isAttendancePhotoRequired"] as const;
  type AllowedField = (typeof ALLOWED_FIELDS)[number];

  const updates: Partial<Record<AllowedField, string>> & { profile?: string } = {};

  for (const field of ALLOWED_FIELDS) {
    if (body[field] !== undefined && body[field] !== "") {
      updates[field] = body[field];
    }
  }

  if (file) {
    updates.profile = file.location;
  }

  if (Object.keys(updates).length === 0) throw new ServiceError("No fields provided to update");

  const user = await AuthRepo.findUserById(Number(userId));
  if (!user) throw new ServiceError("User not found");

  // Connecting Tally (saving its company GUID / name / start date) needs the
  // tally:connect permission. Only an actual CHANGE is checked, so a form
  // that re-submits the stored values unchanged keeps working as before.
  const TALLY_FIELDS = ["tallyGuid", "tallyName", "tallyStartDate"] as const;
  const sameValue = (field: (typeof TALLY_FIELDS)[number], next: any) => {
    const prev = user.get(field) as any;
    if (field === "tallyStartDate") {
      const a = prev ? new Date(prev).getTime() : NaN;
      const b = next ? new Date(next).getTime() : NaN;
      return a === b;
    }
    return String(prev ?? "") === String(next ?? "");
  };
  const changesTally = TALLY_FIELDS.some((f) => updates[f] !== undefined && !sameValue(f, updates[f]));
  if (changesTally) {
    const role = String(user.get("role"));
    const allowed = await userHasPermission(Number(userId), role, "tally", "connect");
    if (!allowed) {
      throw new ServiceError("You don't have permission to connect Tally ('tally:connect')", 403, {
        code: "TALLY_PERMISSION_REQUIRED",
      });
    }
  }

  const updatePayload: any = { ...updates };
  if (updatePayload.tallyStartDate) {
    updatePayload.tallyStartDate = new Date(updatePayload.tallyStartDate);
  }

  await user.update(updatePayload);

  const updatedUser = await AuthRepo.findUserById(Number(userId), [
    "id", "firstName", "lastName", "email", "phone", "dob", "profile", "role", "tallyGuid", "tallyName", "tallyStartDate", "isAttendancePhotoRequired",
  ]);

  return { user: updatedUser };
};

export const updatePassword = async (userId: number, body: any) => {
  const { oldPassword, newPassword } = body || {};
  if (!oldPassword || !newPassword) throw new ServiceError("Please provide old password and new password");
  if (oldPassword === newPassword) throw new ServiceError("New password must be different from the old password");

  const user = await Middleware.getById(User, Number(userId));
  if (!user) throw new ServiceError("User not found");

  const isPasswordValid = await bcrypt.compare(oldPassword, user.get("password") as string);
  if (!isPasswordValid) throw new ServiceError("Old password is incorrect");

  user.set("password", newPassword);
  await user.save();
};

export const forgotPassword = async (body: any) => {
  const { email, tenantId } = body || {};
  if (!email) throw new ServiceError("Email is missing");

  const loginTenantId = tenantId ? Number(tenantId) : null;
  const user: any = await Middleware.FindByEmailInTenant(User, email, loginTenantId);
  // FIX: throwing "User not found" here let anyone enumerate which emails
  // are registered (including which Owners/Admins exist) with zero
  // authentication. The controller always responds "OTP sent to your
  // email" regardless — silently no-op instead of erroring when there's no
  // matching account, so the response is identical either way.
  if (!user) return;

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  user.otp = otp;
  user.otpExpiry = new Date(Date.now() + 10 * 60 * 1000);
  await user.save();
  await PasswordOtp.resetEmailOtpAttempts(Number(user.id));

  forgotpassword("Password Reset OTP", otp, user.email, user.otpExpiry);
};

export const verifyOtp = async (body: any) => {
  const { email, otp, tenantId } = body || {};
  if (!email || !otp) throw new ServiceError("Email and OTP are required");

  const loginTenantId = tenantId ? Number(tenantId) : null;
  const user: any = await Middleware.FindByEmailInTenant(User, email, loginTenantId);
  if (!user) throw new ServiceError("User not found");

  await checkResetOtp(user, otp, { consume: false });

  // Deliberately does NOT consume the OTP any more. This endpoint only tells
  // the UI whether to advance to the "choose a new password" step; the OTP
  // is the actual authorisation for the reset, so changePassword below is
  // what validates and then clears it. Consuming it here was what left
  // changePassword with nothing left to verify.
};

export const changePassword = async (body: any) => {
  const { email, newPassword, otp, tenantId } = body || {};
  if (!email || !newPassword) throw new ServiceError("Email and new password are required");
  // FIX: this took only { email, newPassword } and set the password on
  // whatever account matched — no OTP, no token, no session. POST
  // /admin/reset-password is mounted with no middleware at all
  // (auth.routes.ts), so ANY unauthenticated caller who knew an address
  // could take over ANY account, super_admin included, in one request.
  // Nothing tied this call to the forgot-password/verify-otp steps that
  // precede it; the whole flow was enforced client-side only. The OTP is
  // the reset authorisation, so re-verify it HERE — where the password
  // actually changes — and consume it so it is strictly single-use.
  if (!otp) throw new ServiceError("OTP is required");

  const loginTenantId = tenantId ? Number(tenantId) : null;
  const user: any = await Middleware.FindByEmailInTenant(User, email, loginTenantId);
  if (!user) throw new ServiceError("User not found");

  await checkResetOtp(user, otp, { consume: true });

  user.set("password", newPassword);
  user.otp = null;
  user.otpExpiry = null;
  await user.save();
  await PasswordOtp.afterPasswordReset(Number(user.id));
};

// The e-mail OTP or a code the owner / an admin generated
// (modules/passwordOtp) — 5 wrong tries max for each.
const checkResetOtp = async (user: any, otp: unknown, { consume }: { consume: boolean }) => {
  const emailOk = !!user.otp && user.otp === otp && !!user.otpExpiry && new Date(user.otpExpiry) >= new Date();
  const emailLocked = (await PasswordOtp.emailOtpAttempts(Number(user.id))) >= PasswordOtp.MAX_ATTEMPTS;
  if (emailOk && !emailLocked) return;
  if (await PasswordOtp.matchAdminOtp(Number(user.id), otp, { consume })) return;
  await PasswordOtp.recordEmailOtpFailure(Number(user.id));
  if (emailLocked) throw new ServiceError(PasswordOtp.TOO_MANY_ATTEMPTS);
  if (user.otp && user.otp === otp) throw new ServiceError("OTP has expired");
  throw new ServiceError("Invalid OTP");
};


