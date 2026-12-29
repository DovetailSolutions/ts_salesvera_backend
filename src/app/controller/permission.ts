import { Request, Response } from "express";
import { dropFellowAdmins } from "../../modules/shared/userHierarchy";
import { JwtPayload } from "jsonwebtoken";
import { Op } from "sequelize";
import { Permission } from "../model/permission";
import { UserPermission } from "../model/userPermission";
import { User, Company, CompanyAdmin } from "../../config/dbConnection";
import { invalidatePermissionCache, invalidateCompanyPermissionCache } from "../../config/permissionCache";
import { PERMISSION_TEMPLATES } from "../../config/permissionTemplates";
import { hasCompanyAccess } from "../../modules/shared/companyAccess";
import { getCompanyScopedChildUserIds, getCompanyScopedChildUserIdsFast, getOrgWideUserIdsForCaller } from "../../modules/shared/userHierarchy";
import { SetupAuditLog } from "../model/setupAuditLog";

// Permission change history (Manager Capabilities "Recent changes"): one
// row per grant / revoke that actually changed something, in the existing
// setup_audit_log with entityType "permission" and entityId = the
// person whose permissions changed. Best effort — a failed log write never
// fails the change itself.
const logPermissionChange = async (
  targetUserId: number,
  action: "granted" | "revoked",
  actor: { id: number; role: string },
  permissionIds: number[],
  extra: Record<string, any> = {}
) => {
  if (!permissionIds.length) return;
  try {
    const perms = await Permission.findAll({ where: { id: { [Op.in]: permissionIds } }, attributes: ["id", "module", "action"] });
    await SetupAuditLog.create({
      entityType: "permission",
      entityId: targetUserId,
      action,
      actorId: actor.id,
      actorRole: actor.role,
      detail: { permissions: perms.map((p: any) => ({ id: p.id, key: `${p.module}:${p.action}` })), ...extra },
    } as any);
  } catch (e) {
    console.error("permission audit log failed:", e);
  }
};

// ============================================================
// Permission Controller
//
// HIERARCHY (enforced in every function):
//   super_admin → can assign to admin
//   admin       → can assign to manager (same company only)
//   manager     → can assign to employee (same company only)
//
// Anti-privilege-escalation rule:
//   You can only grant a permission you YOURSELF possess.
//   (super_admin is exempt — they have all permissions by definition)
// ============================================================

interface AuthRequest extends Request {
  userData?: string | JwtPayload;
}

// Returns all subordinate userIds below a given user (does NOT include the user itself).
// Only traverses downward — never climbs up to the company root.
export const getSubordinateIdsDown = async (userId: number): Promise<number[]> => {
  const result: number[] = [];
  const queue: number[] = [userId];
  const visited = new Set<number>([userId]);

  while (queue.length > 0) {
    const pid = queue.shift()!;
    const user = await (User as any).findByPk(pid, {
      include: [{ model: User, as: "createdUsers", attributes: ["id", "role"], through: { attributes: [] } }],
    });

    if (user?.createdUsers) {
      for (const child of user.createdUsers) {
        if (!visited.has(child.id) && child.role !== "super_admin") {
          visited.add(child.id);
          result.push(child.id);
          queue.push(child.id);
        }
      }
    }
  }

  return result;
};

// Roles a caller can assign to individual users
// FIX: "user" was missing "manager" here — inconsistent with
// ROLE_ASSIGNABLE_ROLES below (used for bulk-by-role), and with
// UserManagement.jsx's UI, which already lets a "user" caller open the
// permissions editor on a manager row. Saving there hit a 403 because this
// map never allowed it.
const ASSIGNABLE_ROLES: Record<string, string[]> = {
  super_admin: ["user", "admin", "manager", "employee"],
  user:        ["admin", "manager"],
  admin:       ["manager", "employee"],
  manager:     ["employee"],
};

// Roles a caller can bulk-assign to via /assign-role
const ROLE_ASSIGNABLE_ROLES: Record<string, string[]> = {
  super_admin: ["user", "admin", "manager", "employee"],
  user:        ["admin", "manager", "employee"],
  admin:       ["manager", "employee"],
  manager:     ["employee"],
};

// ─── Helper: get own permission set ────────────────────────────────────────
const getOwnPermissions = async (
  userId: number,
  // companyId: number | null,
  role: string
): Promise<Set<string> | null> => {
  // super_admin has all permissions — return null to signal "no check needed"
  if (role === "super_admin") return null;

  const whereClause: any = { userId };
  // if (companyId) whereClause.companyId = companyId;

  const records = await UserPermission.findAll({
    where: whereClause,
    include: [{ model: Permission, as: "permission", attributes: ["module", "action"] }],
  });

  return new Set(records.map((r: any) => `${r.permission.module}:${r.permission.action}`));
};

// ─── Helper: find target user and validate they belong to same company ──────
const findTargetUser = async (
  targetUserId: number,
  // companyId: number
): Promise<{ id: number; role: string } | null> => {
  // We need the user's companyId — stored in user_permissions or via Company table.
  // Simple approach: check user_permissions for companyId OR join Company.
  // Here we look at the company table's adminId / direct membership.
  // For now, we'll validate via checking user exists in the system and
  // that the caller's companyId is used for the assignment (enforced above).
  const user = await (User as any).findOne({
    where: { id: targetUserId, status: "active" },
    attributes: ["id", "role"],
  });
  return user ? { id: user.id, role: user.role } : null;
};

// ─── Helper: resolve target userIds for a bulk-by-role operation ────────────
// "user" is the tenant ROOT — it doesn't belong to any company, so it can't
// be resolved via the company->adminId tree walk every other role uses.
// Only super_admin can ever target it (enforced by ROLE_ASSIGNABLE_ROLES),
// and super_admin sees the whole platform, so the query is a flat,
// company-less lookup instead of the tree walk below.
//
// Returns { userIds, error } — error is set (and userIds empty) when the
// company-scoped path is required but no companyId/company was resolvable.
const resolveRoleTargetUserIds = async (
  targetRole: string,
  effectiveCompanyId: number | null
): Promise<{ userIds: number[]; error?: string }> => {
  if (targetRole === "user") {
    const users = await (User as any).findAll({
      where: { role: "user", status: "active" },
      attributes: ["id"],
    });
    return { userIds: users.map((u: any) => u.id) };
  }

  if (!effectiveCompanyId) {
    return { userIds: [], error: "companyId is required" };
  }

  const company = await (Company as any).findByPk(effectiveCompanyId, { attributes: ["id", "adminId"] });
  if (!company) {
    return { userIds: [], error: "Company not found" };
  }

  if (targetRole === "admin") {
    // FIX: walking down from company.adminId via getAllChildIds never
    // matched "admin" at all — that helper returns descendants only, and
    // the admin IS the root, not a descendant of themselves. Resolve the
    // company's admin(s) directly instead: the legacy single Company.adminId
    // plus any additional admins from the CompanyAdmin junction table
    // (multi-company-admin support).
    const adminIds = new Set<number>();
    if (company.adminId) adminIds.add(company.adminId);
    const junctionAdmins = await (CompanyAdmin as any).findAll({
      where: { companyId: effectiveCompanyId },
      attributes: ["adminId"],
    });
    junctionAdmins.forEach((a: any) => adminIds.add(a.adminId));

    if (adminIds.size === 0) return { userIds: [] };

    const activeAdmins = await (User as any).findAll({
      where: { id: { [Op.in]: Array.from(adminIds) }, role: "admin", status: "active" },
      attributes: ["id"],
    });
    return { userIds: activeAdmins.map((u: any) => u.id) };
  }

  // manager / employee — walk down from EVERY one of this company's
  // admins (the legacy single Company.adminId plus any additional admins
  // via the CompanyAdmin junction — mirrors the "admin" branch above, which
  // already merges both), scoped to only people who actually belong to this
  // company.
  // FIX: was getAllChildIds(company.adminId) — company-blind, and only ever
  // walked from the single primary admin. An admin administering more than
  // one company had bulk role actions (grant/revoke/list-by-role) silently
  // apply to ALL of their companies' staff, not just the one the caller was
  // actually verified against via hasCompanyAccess above — and a company's
  // OTHER (junction-linked) admins' teams were skipped entirely.
  const roleAdminIds = new Set<number>();
  if (company.adminId) roleAdminIds.add(company.adminId);
  const roleJunctionAdmins = await (CompanyAdmin as any).findAll({
    where: { companyId: effectiveCompanyId },
    attributes: ["adminId"],
  });
  roleJunctionAdmins.forEach((a: any) => roleAdminIds.add(a.adminId));

  if (roleAdminIds.size === 0) return { userIds: [] };

  // PERF: batched level-by-level walk (same result as getCompanyScopedChildUserIds,
  // one query per hierarchy level instead of one per person — the per-person
  // walk took ~5s for a 40-person company on the remote DB).
  const scopedIdSets = await Promise.all(
    Array.from(roleAdminIds).map((rootId) => getCompanyScopedChildUserIdsFast(rootId, effectiveCompanyId))
  );
  const allChildIds = Array.from(new Set(scopedIdSets.flat()));

  const roleUsers = await (User as any).findAll({
    where: { id: { [Op.in]: allChildIds }, role: targetRole, status: "active" },
    attributes: ["id"],
  });
  return { userIds: roleUsers.map((u: any) => u.id) };
};

// ============================================================
// GET /permissions/all
// Returns every permission in the master table.
// Any authenticated user can view this (used for the permission matrix UI).
// ============================================================
export const getAllPermissions = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const permissions = await Permission.findAll({
      order: [["module", "ASC"], ["action", "ASC"]],
    });

    // Group by module for easy frontend consumption
    const grouped: Record<string, any[]> = {};
    for (const p of permissions) {
      if (!grouped[p.module]) grouped[p.module] = [];
      grouped[p.module].push({ id: p.id, action: p.action, description: p.description });
    }

    return res.status(200).json({ success: true, data: { permissions, grouped } });
  } catch (err) {
    console.error("getAllPermissions error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// ============================================================
// GET /permissions/template/:role
// Returns a sensible DEFAULT set of permission IDs for onboarding a new
// user of the given role — used to pre-populate the registration wizard's
// permission step instead of starting from a blank matrix every time.
//
// The result is intersected with the caller's own current permission set
// (assignPermissions enforces "you can only grant what you yourself have"),
// so every id returned here is guaranteed assignable without a 403 —
// super_admin gets the full, unfiltered template since they hold everything.
// ============================================================
export const getPermissionTemplate = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const userData = req.userData as any;
    const { role: callerRole, userId: callerId } = userData;
    const targetRole = req.params.role;

    const template = PERMISSION_TEMPLATES[targetRole];
    if (!template) {
      return res.status(400).json({
        success: false,
        message: `No default permission template for role '${targetRole}'`,
      });
    }

    const templateKeys = new Set(template.map(([m, a]) => `${m}:${a}`));
    const allPermissions = await Permission.findAll({ attributes: ["id", "module", "action"] });

    let matching = allPermissions.filter((p: any) => templateKeys.has(`${p.module}:${p.action}`));

    if (callerRole !== "super_admin") {
      const ownPerms = await getOwnPermissions(callerId, callerRole);
      if (ownPerms) {
        matching = matching.filter((p: any) => ownPerms.has(`${p.module}:${p.action}`));
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        role: targetRole,
        permissionIds: matching.map((p: any) => p.id),
      },
    });
  } catch (err) {
    console.error("getPermissionTemplate error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// ============================================================
// GET /permissions/user/:userId
// Returns the effective permission list for a specific user.
// Admin can only view users in their company.
// ============================================================
export const getUserPermissions = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const userData = req.userData as any;
    const { role, userId: callerId, companyId } = userData;
    const targetUserId = Number(req.params.userId);

    // FIX: this endpoint had NO authorization check at all — any
    // authenticated caller (down to a employee) could view ANY other
    // user's permission list, including a super_admin's, just by supplying
    // their id in the URL. Allow: viewing your own permissions, or a target
    // inside the caller's own company-scoped org (super_admin exempt, same
    // as every other permission-management action in this file).
    if (role !== "super_admin" && targetUserId !== Number(callerId)) {
      // A manager only ever manages permissions for their own team — the
      // org-wide set let them read the admin's and other managers' teams'
      // permission sets too.
      const orgIds = role === "manager"
        ? await dropFellowAdmins(Number(callerId), await getCompanyScopedChildUserIds(Number(callerId), companyId ? Number(companyId) : null))
        : await dropFellowAdmins(Number(callerId), await getOrgWideUserIdsForCaller(
            Number(callerId),
            String(role),
            companyId ? Number(companyId) : null
          ));
      if (!orgIds.includes(targetUserId)) {
        return res.status(403).json({
          success: false,
          message: "You are not authorized to view this user's permissions",
        });
      }
    }

    // Individual permissions are stored without companyId (see assignPermissions).
    // Access is controlled by role hierarchy — no companyId filter needed here.
    const whereClause: any = { userId: targetUserId };

    const records = await UserPermission.findAll({
      where: whereClause,
      include: [
        {
          model: Permission,
          as: "permission",
          attributes: ["id", "module", "action", "description"],
        },
      ],
    });

    // Build permission matrix: { module: { action: true } }
    const matrix: Record<string, Record<string, boolean>> = {};
    const flat: string[] = [];

    for (const r of records as any[]) {
      const { module, action } = r.permission;
      if (!matrix[module]) matrix[module] = {};
      matrix[module][action] = true;
      flat.push(`${module}:${action}`);
    }

    return res.status(200).json({
      success: true,
      data: {
        userId: targetUserId,
        permissions: flat,
        matrix,
        raw: records,
      },
    });
  } catch (err) {
    console.error("getUserPermissions error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// ============================================================
// POST /permissions/assign
// Assign one or more permissions to a user.
// Body: { targetUserId, companyId (optional for super_admin), permissionIds: number[] }
//
// Rules:
//  1. Caller can only assign to their directly subordinate role
//  2. Caller can only assign permissions they themselves have
//  3. Admin/Manager scoped to their companyId
// ============================================================
export const assignPermissions = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const userData = req.userData as any;
    const { role, userId: callerId, companyId: callerCompanyId } = userData;
// companyId: bodyCompanyId
    const { targetUserId, permissionIds } = req.body;

    if (!targetUserId || !permissionIds || !Array.isArray(permissionIds) || permissionIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "targetUserId and permissionIds[] are required",
      });
    }

    // super_admin and user manage multiple companies — they pass companyId in body; others use JWT companyId
    // const effectiveCompanyId: number =
    //   (role === "super_admin" || role === "user") ? Number(bodyCompanyId) : Number(callerCompanyId);

    // if (!effectiveCompanyId) {
    //   return res.status(400).json({ success: false, message: "companyId is required" });
    // }

    // ── Validate target user exists ─────────────────────────────────
    const targetUser = await findTargetUser(Number(targetUserId));
    if (!targetUser) {
      return res.status(404).json({ success: false, message: "Target user not found or inactive" });
    }

    // ── Company isolation: caller cannot touch users outside their own
    // company-scoped org. FIX: this used to compare tenantId only —
    // tenantId is shared by every company under the same Owner ("user"),
    // so an Admin in Company A and a Manager in Company B (same Owner,
    // different companies) were treated as same-tenant and this check
    // never fired. Mirrors the already-correct check in getUserPermissions
    // above.
    if (role !== "super_admin" && Number(targetUserId) !== Number(callerId)) {
      const orgIds = await dropFellowAdmins(Number(callerId), await getOrgWideUserIdsForCaller(
        Number(callerId),
        String(role),
        callerCompanyId ? Number(callerCompanyId) : null
      ));
      if (!orgIds.includes(Number(targetUserId))) {
        return res.status(403).json({
          success: false,
          message: "Cannot assign permissions to users outside your company",
        });
      }
    }

    // ── Hierarchy check: can caller assign to target's role? ─────────
    const allowedRoles = ASSIGNABLE_ROLES[role] || [];
    if (!allowedRoles.includes(targetUser.role)) {
      return res.status(403).json({
        success: false,
        message: `${role} cannot assign permissions to ${targetUser.role}`,
      });
    }

    // ── Anti-escalation: caller must own each permission they're granting ──
    // user provides companyId in body, so use effectiveCompanyId for their permission lookup
    // const ownPermsCompanyId = role === "user" ? effectiveCompanyId : callerCompanyId;
    const ownPerms = await getOwnPermissions(callerId, role); 
// ownPermsCompanyId
    // ── Validate all permissionIds exist ────────────────────────────
    const permsToAssign = await Permission.findAll({
      where: { id: { [Op.in]: permissionIds } },
    });

    if (permsToAssign.length !== permissionIds.length) {
      return res.status(400).json({
        success: false,
        message: "One or more invalid permissionIds",
      });
    }

    // ── Check anti-escalation for each permission ────────────────────
    if (ownPerms !== null) {
      for (const perm of permsToAssign) {
        const key = `${perm.module}:${perm.action}`;
        if (!ownPerms.has(key)) {
          return res.status(403).json({
            success: false,
            message: `You do not have '${key}' permission — you cannot assign it to others`,
          });
        }
      }
    }

    // ── Bulk upsert (findOrCreate for each) ─────────────────────────
    const results = await Promise.all(
      permissionIds.map((permId: number) =>
        UserPermission.findOrCreate({
          where: {
            userId: Number(targetUserId),
            permissionId: permId,
            // companyId: effectiveCompanyId,
          },
          defaults: {
            userId: Number(targetUserId),
            permissionId: permId,
            // companyId: effectiveCompanyId,
            grantedBy: callerId,
          },
        })
      )
    );

    const created = results.filter(([, wasCreated]) => wasCreated).length;
    const skipped = results.length - created;
    await logPermissionChange(
      Number(targetUserId),
      "granted",
      { id: Number(callerId), role: String(role) },
      permissionIds.filter((_: number, i: number) => results[i]?.[1]).map(Number)
    );

    // Invalidate cache for the target user
    invalidatePermissionCache(Number(targetUserId));

    // Propagate new permissions to all admins created by this user
    if (targetUser.role === "user") {
      const userWithAdmins = await (User as any).findByPk(Number(targetUserId), {
        include: [{
          model: User,
          as: "createdUsers",
          where: { role: "admin", status: "active" },
          required: false,
          attributes: ["id"],
          through: { attributes: [] },
        }],
        attributes: ["id"],
      });

      const adminUsers: any[] = userWithAdmins?.createdUsers || [];

      for (const admin of adminUsers) {
        // null-scoped (admin not yet linked to a company)
        await Promise.all(
          permissionIds.map((permId: number) =>
            UserPermission.findOrCreate({
              where: { userId: admin.id, permissionId: permId, companyId: null },
              defaults: { userId: admin.id, permissionId: permId, companyId: null, grantedBy: callerId },
            })
          )
        );

        // company-scoped (for each company this admin is linked to)
        const adminCompanies = await (Company as any).findAll({
          where: { adminId: admin.id },
          attributes: ["id"],
        });

        for (const company of adminCompanies) {
          await Promise.all(
            permissionIds.map((permId: number) =>
              UserPermission.findOrCreate({
                where: { userId: admin.id, permissionId: permId, companyId: company.id },
                defaults: { userId: admin.id, permissionId: permId, companyId: company.id, grantedBy: callerId },
              })
            )
          );
        }

        invalidatePermissionCache(admin.id);
      }
    }

    return res.status(200).json({
      success: true,
      message: `Permissions assigned: ${created} new, ${skipped} already existed`,
      data: { assigned: created, alreadyExisted: skipped },
    });
  } catch (err) {
    console.error("assignPermissions error:", err);
    return res.status(500).json({ success: false, message: "Server error", error: err instanceof Error ? err.message : err });
  }
};

// ============================================================
// DELETE /permissions/revoke
// Revoke one or more permissions from a user.
// Body: { targetUserId, companyId (optional for super_admin), permissionIds: number[] }
// ============================================================
export const revokePermissions = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const userData = req.userData as any;
    const { role, userId: callerId, companyId: callerCompanyId } = userData;

    const { targetUserId, permissionIds } = req.body;

    if (!targetUserId || !permissionIds || !Array.isArray(permissionIds)) {
      return res.status(400).json({
        success: false,
        message: "targetUserId and permissionIds[] are required",
      });
    }

    // Validate target user
    const targetUser = await findTargetUser(Number(targetUserId));
    if (!targetUser) {
      return res.status(404).json({ success: false, message: "Target user not found" });
    }

    // ── Company isolation ─────────────────────────────────────────────
    // FIX: see identical note in assignPermissions above — tenantId alone
    // is too coarse (shared across every company under the same Owner).
    if (role !== "super_admin" && Number(targetUserId) !== Number(callerId)) {
      const orgIds = await dropFellowAdmins(Number(callerId), await getOrgWideUserIdsForCaller(
        Number(callerId),
        String(role),
        callerCompanyId ? Number(callerCompanyId) : null
      ));
      if (!orgIds.includes(Number(targetUserId))) {
        return res.status(403).json({
          success: false,
          message: "Cannot revoke permissions from users outside your company",
        });
      }
    }

    // Hierarchy check
    const allowedRoles = ASSIGNABLE_ROLES[role] || [];
    if (!allowedRoles.includes(targetUser.role)) {
      return res.status(403).json({
        success: false,
        message: `${role} cannot revoke permissions from ${targetUser.role}`,
      });
    }

    // Which of these the person actually has (for the change history).
    const hadRows: any[] = await UserPermission.findAll({
      where: { userId: Number(targetUserId), permissionId: { [Op.in]: permissionIds } },
      attributes: ["permissionId"],
    });
    const deleted = await UserPermission.destroy({
      where: {
        userId: Number(targetUserId),
        permissionId: { [Op.in]: permissionIds },
      },
    });

    invalidatePermissionCache(Number(targetUserId));

    // Cascade: revoke the same permissions from all subordinates of the target user
    const onlySubordinates = await getSubordinateIdsDown(Number(targetUserId));

    let cascadeRevoked = 0;
    if (onlySubordinates.length > 0) {
      cascadeRevoked = await UserPermission.destroy({
        where: {
          userId: { [Op.in]: onlySubordinates },
          permissionId: { [Op.in]: permissionIds },
        },
      });

      for (const subId of onlySubordinates) {
        invalidatePermissionCache(subId);
      }
    }

    // Propagate revocation to all admins created by this user
    if (targetUser.role === "user") {
      const userWithAdmins = await (User as any).findByPk(Number(targetUserId), {
        include: [{
          model: User,
          as: "createdUsers",
          where: { role: "admin", status: "active" },
          required: false,
          attributes: ["id"],
          through: { attributes: [] },
        }],
        attributes: ["id"],
      });

      const adminUsers: any[] = userWithAdmins?.createdUsers || [];

      for (const admin of adminUsers) {
        // revoke null-scoped
        await UserPermission.destroy({
          where: { userId: admin.id, permissionId: { [Op.in]: permissionIds }, companyId: null },
        });

        // revoke from each company the admin is linked to
        const adminCompanies = await (Company as any).findAll({
          where: { adminId: admin.id },
          attributes: ["id"],
        });

        for (const company of adminCompanies) {
          await UserPermission.destroy({
            where: { userId: admin.id, permissionId: { [Op.in]: permissionIds }, companyId: company.id },
          });
        }

        invalidatePermissionCache(admin.id);
      }
    }

    await logPermissionChange(
      Number(targetUserId),
      "revoked",
      { id: Number(callerId), role: String(role) },
      Array.from(new Set(hadRows.map((r) => Number(r.permissionId)))),
      { cascadeRevoked, subordinates: onlySubordinates.length }
    );

    return res.status(200).json({
      success: true,
      message: `${deleted} permission(s) revoked from user; ${cascadeRevoked} cascaded to ${onlySubordinates.length} subordinate(s)`,
      data: { revoked: deleted, cascadeRevoked, subordinatesAffected: onlySubordinates.length },
    });
  } catch (err) {
    console.error("revokePermissions error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// ============================================================
// POST /permissions/assign-bulk-role
// Convenience: assign all permissions of a certain set to all
// users of a given role within a company (e.g., give all managers attendance:view)
// Body: { targetRole, companyId, permissionIds: number[] }
// Only callable by: admin (for manager), manager (for employee)
// ============================================================
export const assignPermissionsToRole = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const userData = req.userData as any;
    const { role, userId: callerId, companyId: callerCompanyId } = userData;

    const { targetRole, companyId: bodyCompanyId, permissionIds } = req.body;

    if (!targetRole || !permissionIds || !Array.isArray(permissionIds)) {
      return res.status(400).json({
        success: false,
        message: "targetRole and permissionIds[] are required",
      });
    }

    // companyId is optional in body — falls back to JWT-resolved companyId
    const effectiveCompanyId: number | null = bodyCompanyId
      ? Number(bodyCompanyId)
      : callerCompanyId ? Number(callerCompanyId) : null;

    // FIX: effectiveCompanyId was taken straight from the request body with
    // no check that the caller actually has any relationship to that
    // company — an admin could pass an arbitrary companyId and bulk-grant
    // permissions to a totally unrelated company's managers/employees.
    // "user" targetRole is exempt (platform-wide by design, see
    // resolveRoleTargetUserIds); super_admin is exempt (legitimately
    // platform-wide).
    if (targetRole !== "user" && role !== "super_admin") {
      if (!effectiveCompanyId || !(await hasCompanyAccess(effectiveCompanyId, Number(callerId), role))) {
        return res.status(403).json({ success: false, message: "You do not have access to this company" });
      }
    }

    // Hierarchy check
    const allowedRoles = ROLE_ASSIGNABLE_ROLES[role] || [];
    if (!allowedRoles.includes(targetRole)) {
      return res.status(403).json({
        success: false,
        message: `${role} cannot assign permissions to role '${targetRole}'`,
      });
    }

    // Anti-escalation check
    const ownPerms = await getOwnPermissions(callerId, role);
    // callerCompanyId
    const permsToAssign = await Permission.findAll({
      where: { id: { [Op.in]: permissionIds } },
    });

    if (ownPerms !== null) {
      for (const perm of permsToAssign) {
        const key = `${perm.module}:${perm.action}`;
        if (!ownPerms.has(key)) {
          return res.status(403).json({
            success: false,
            message: `You do not have '${key}' permission — cannot assign it`,
          });
        }
      }
    }

    // Resolve target users — "user" is a platform-wide lookup (tenant roots
    // aren't scoped to a company); every other role walks the target
    // company's admin-rooted hierarchy tree.
    const { userIds, error: resolveError } = await resolveRoleTargetUserIds(targetRole, effectiveCompanyId);
    if (resolveError) {
      return res.status(400).json({ success: false, message: resolveError });
    }

    if (userIds.length === 0) {
      return res.status(200).json({
        success: true,
        message: `No active users with role '${targetRole}' found`,
        data: { assigned: 0 },
      });
    }

    // Bulk assign — PERF: was one findOrCreate per (user × permission), i.e.
    // hundreds of sequential DB round trips (35 employees × 20 permissions =
    // 700 → minutes; the request looked hung). Now: one read of what already
    // exists + one bulk insert of the missing rows. Same rows as before
    // (unique key userId+permissionId+companyId); ignoreDuplicates covers a
    // concurrent grant.
    const validPermIds = permsToAssign.map((p: any) => Number(p.id));
    // A permission already held — for this company OR saved without a company
    // (older grants; permissions are read company-agnostically) — is skipped,
    // so a bulk grant doesn't add duplicate rows for what people already have.
    const existing = (await UserPermission.findAll({
      where: {
        userId: { [Op.in]: userIds },
        permissionId: { [Op.in]: validPermIds },
        [Op.or]: [{ companyId: effectiveCompanyId as any }, { companyId: null as any }],
      },
      attributes: ["userId", "permissionId"],
      raw: true,
    })) as any[];
    const have = new Set(existing.map((r) => `${r.userId}:${r.permissionId}`));
    const rows: any[] = [];
    for (const uid of userIds) {
      for (const permId of validPermIds) {
        if (!have.has(`${uid}:${permId}`)) {
          rows.push({ userId: uid, permissionId: permId, companyId: effectiveCompanyId, grantedBy: callerId });
        }
      }
    }
    if (rows.length) await UserPermission.bulkCreate(rows, { ignoreDuplicates: true });
    const totalAssigned = rows.length;
    for (const uid of userIds) invalidatePermissionCache(uid);

    return res.status(200).json({
      success: true,
      message: `Bulk assigned ${totalAssigned} new permissions to ${userIds.length} ${targetRole}(s)`,
      data: { usersAffected: userIds.length, permissionsAssigned: totalAssigned },
    });
  } catch (err) {
    console.error("assignPermissionsToRole error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// ============================================================
// GET /permissions/users-by-role?role=employee
// Returns all active users in the caller's company with the given role.
// Used by admin/manager to preview who will be affected before bulk-assigning.
// Query params: role (required), companyId (required only for super_admin)
// ============================================================
export const getUsersByRole = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const userData = req.userData as any;
    const { role: callerRole, companyId: callerCompanyId } = userData;
    const { role: targetRole, companyId: queryCompanyId } = req.query;

    const VALID_ROLES = ["admin", "manager", "employee", "user"];
    if (!targetRole || !VALID_ROLES.includes(targetRole as string)) {
      return res.status(400).json({
        success: false,
        message: "Query param 'role' is required and must be one of: admin, manager, employee, user",
      });
    }

    // Hierarchy check: caller can only view users of roles they can assign to
    const allowedRoles = ROLE_ASSIGNABLE_ROLES[callerRole] || [];
    if (!allowedRoles.includes(targetRole as string)) {
      return res.status(403).json({
        success: false,
        message: `${callerRole} cannot fetch users with role '${targetRole}'`,
      });
    }

    // companyId is optional in query — falls back to JWT-resolved companyId.
    // Not required at all when targeting "user" (platform-wide, see below —
    // a "user" account is the tenant root and doesn't belong to any company).
    const effectiveCompanyId: number | null = queryCompanyId
      ? Number(queryCompanyId)
      : callerCompanyId ? Number(callerCompanyId) : null;

    if (!effectiveCompanyId && targetRole !== "user") {
      return res.status(400).json({ success: false, message: "companyId is required" });
    }

    // FIX: effectiveCompanyId was taken straight from the query string with
    // no check that the caller actually has any relationship to that
    // company — an admin could pass an arbitrary companyId and list every
    // user (plus their full permission breakdown) for a totally unrelated
    // company.
    if (effectiveCompanyId && callerRole !== "super_admin") {
      if (!(await hasCompanyAccess(effectiveCompanyId, Number(userData.userId), callerRole))) {
        return res.status(403).json({ success: false, message: "You do not have access to this company" });
      }
    }

    // Delegates to the same resolver assignPermissionsToRole/
    // revokePermissionsFromRole use, so all three stay in lockstep.
    const { userIds, error: resolveError } = await resolveRoleTargetUserIds(targetRole as string, effectiveCompanyId);
    if (resolveError) {
      return res.status(400).json({ success: false, message: resolveError });
    }

    const attrs = ["id", "firstName", "lastName", "email", "phone", "role", "profile", "createdAt"];
    const users = await (User as any).findAll({
      where: { id: { [Op.in]: userIds } },
      attributes: attrs,
      order: [["firstName", "ASC"]],
    });

    // Per-user permission breakdown — lets the caller see who already has
    // more/fewer permissions than their peers in the same role before
    // bulk-granting/revoking everyone identically, instead of applying the
    // action blind with no visibility into the current state.
    const userPerms = userIds.length
      ? await UserPermission.findAll({
          where: { userId: { [Op.in]: userIds } },
          include: [{ model: Permission, as: "permission", attributes: ["id", "module", "action"] }],
        })
      : [];

    const permsByUser: Record<number, { id: number; module: string; action: string }[]> = {};
    for (const up of userPerms as any[]) {
      if (!up.permission) continue;
      if (!permsByUser[up.userId]) permsByUser[up.userId] = [];
      permsByUser[up.userId].push({ id: up.permission.id, module: up.permission.module, action: up.permission.action });
    }

    const usersWithPermissions = users.map((u: any) => {
      const perms = permsByUser[u.id] || [];
      return {
        ...u.toJSON(),
        permissionCount: perms.length,
        permissions: perms,
      };
    });

    const maxPermissionCount = usersWithPermissions.reduce(
      (max: number, u: any) => Math.max(max, u.permissionCount),
      0
    );

    return res.status(200).json({
      success: true,
      data: {
        role: targetRole,
        companyId: effectiveCompanyId,
        count: usersWithPermissions.length,
        maxPermissionCount,
        users: usersWithPermissions,
      },
    });
  } catch (err) {
    console.error("getUsersByRole error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// ============================================================
// GET /permissions/my
// Returns the calling user's own permission set.
// ============================================================
export const getMyPermissions = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const userData = req.userData as any;
    const { role, userId, companyId } = userData;

    // Super admin has everything
    if (role === "super_admin") {
      const all = await Permission.findAll({ order: [["module", "ASC"], ["action", "ASC"]] });
      return res.status(200).json({
        success: true,
        data: {
          role: "super_admin",
          note: "Super Admin has ALL permissions",
          permissions: all.map((p) => `${p.module}:${p.action}`),
        },
      });
    }

    // Admin / Manager / Sale person — fetch from DB (only what was granted)
    // companyId intentionally omitted: permissions are stored without companyId scope
    const records = await UserPermission.findAll({
      where: { userId },
      include: [{ model: Permission, as: "permission", attributes: ["module", "action", "description"] }],
    });
     const all = await Permission.findAll({ order: [["module", "ASC"], ["action", "ASC"]] });

    const matrix: Record<string, Record<string, boolean>> = {};
    const flat: string[] = [];
    for (const r of records as any[]) {
      const { module, action } = r.permission;
      if (!matrix[module]) matrix[module] = {};
      matrix[module][action] = true;
      flat.push(`${module}:${action}`);
    }

    const allPermissions: Record<string, string[]> = {};
    for (const p of all) {
      if (!allPermissions[p.module]) allPermissions[p.module] = [];
      allPermissions[p.module].push(p.action);
    }

    return res.status(200).json({
      success: true,
      data: { role, companyId, permissions: flat, matrix, allPermissions },
    });
  } catch (err) {
    console.error("getMyPermissions error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// ============================================================
// DELETE /permissions/revoke-role
// Revoke one or more permissions from ALL users of a given role in a company.
// Body: { targetRole, companyId, permissionIds: number[] }
// Callable by: super_admin (any role), admin (manager/employee), manager (employee)
// ============================================================
export const revokePermissionsFromRole = async (req: AuthRequest, res: Response): Promise<any> => {
  try {
    const userData = req.userData as any;
    const { role, companyId: callerCompanyId } = userData;

    const { targetRole, companyId: bodyCompanyId, permissionIds } = req.body;

    if (!targetRole || !permissionIds || !Array.isArray(permissionIds) || permissionIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "targetRole and permissionIds[] are required",
      });
    }

    // companyId is optional in body — falls back to JWT-resolved companyId.
    // Not required at all when targeting "user" (platform-wide, see below).
    const effectiveCompanyId: number | null = bodyCompanyId
      ? Number(bodyCompanyId)
      : callerCompanyId ? Number(callerCompanyId) : null;

    if (!effectiveCompanyId && targetRole !== "user") {
      return res.status(400).json({ success: false, message: "companyId is required" });
    }

    // FIX: effectiveCompanyId was taken straight from the request body with
    // no check that the caller actually has any relationship to that
    // company — an admin could pass an arbitrary companyId and bulk-revoke
    // permissions from a totally unrelated company's managers/employees.
    if (effectiveCompanyId && role !== "super_admin") {
      if (!(await hasCompanyAccess(effectiveCompanyId, Number(userData.userId), role))) {
        return res.status(403).json({ success: false, message: "You do not have access to this company" });
      }
    }

    // Hierarchy check
    const allowedRoles = ROLE_ASSIGNABLE_ROLES[role] || [];
    if (!allowedRoles.includes(targetRole)) {
      return res.status(403).json({
        success: false,
        message: `${role} cannot revoke permissions from role '${targetRole}'`,
      });
    }

    // Validate all permissionIds exist
    const permsToRevoke = await Permission.findAll({
      where: { id: { [Op.in]: permissionIds } },
    });
    if (permsToRevoke.length !== permissionIds.length) {
      return res.status(400).json({ success: false, message: "One or more invalid permissionIds" });
    }

    // Resolve target users — "user" is a platform-wide lookup; every other
    // role walks the target company's admin-rooted hierarchy tree.
    const { userIds, error: resolveError } = await resolveRoleTargetUserIds(targetRole, effectiveCompanyId);
    if (resolveError) {
      return res.status(400).json({ success: false, message: resolveError });
    }

    if (userIds.length === 0) {
      return res.status(200).json({
        success: true,
        message: `No active users with role '${targetRole}' found`,
        data: { revoked: 0, usersAffected: 0 },
      });
    }

    // Bulk delete matching rows
    const totalRevoked = await UserPermission.destroy({
      where: {
        userId: { [Op.in]: userIds },
        permissionId: { [Op.in]: permissionIds },
      },
    });

    for (const uid of userIds) {
      invalidatePermissionCache(uid);
    }

    return res.status(200).json({
      success: true,
      message: `Revoked ${totalRevoked} permission record(s) from ${userIds.length} ${targetRole}(s)`,
      data: { revoked: totalRevoked, usersAffected: userIds.length },
    });
  } catch (err) {
    console.error("revokePermissionsFromRole error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
