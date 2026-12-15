import { Company, CompanyAdmin } from "../../config/dbConnection";

// ============================================================
// Company of a team's root — the user at the top of an employee/manager's
// "created by" chain. Used wherever an employee's company is worked out by
// walking up that chain (tokenCheck, login, profile).
//
// FIX: those walks used to look ONLY at Company.adminId (the company's
// primary admin). An admin linked to the company through the CompanyAdmin
// junction (POST /admin/assign-company-admin) — or a company whose adminId
// was never set (Register Company leaves it null) — resolved to no company,
// so every employee under that admin got "No active company is associated
// with your account" / "No company context". A chain that ends at the
// tenant owner (role "user", e.g. an employee the owner created directly)
// also resolved to nothing, because the walk only stopped at admins.
//
// Resolution order (first match wins, lowest company id for determinism):
//   1. primary admin   → Company.adminId
//   2. assigned admin  → CompanyAdmin junction
//   3. tenant owner    → Company.userId
// ============================================================

/** Roles at which a "created by" walk stops: the root of a company team. */
export const isTeamRootRole = (role: string | null | undefined) =>
  role === "admin" || role === "user" || role === "super_admin";

export const findRootCompanyId = async (rootUserId: number | null | undefined): Promise<number | null> => {
  if (!rootUserId) return null;
  const id = Number(rootUserId);

  const primary: any = await (Company as any).findOne({
    where: { adminId: id },
    attributes: ["id"],
    order: [["id", "ASC"]],
  });
  if (primary) return Number(primary.id);

  const assignment: any = await (CompanyAdmin as any).findOne({
    where: { adminId: id },
    attributes: ["companyId"],
    order: [["companyId", "ASC"]],
  });
  if (assignment) return Number(assignment.companyId);

  const owned: any = await (Company as any).findOne({
    where: { userId: id },
    attributes: ["id"],
    order: [["id", "ASC"]],
  });
  return owned ? Number(owned.id) : null;
};

/**
 * The company a user belongs to, worked out the same way as at login:
 * admin → company they administer · manager → company they manage ·
 * employee → walk up the "created by" chain to the team root, then
 * findRootCompanyId. Used where only a user id is known (e.g. repairing
 * rows saved without a company).
 */
export const resolveUserCompanyId = async (userId: number | null | undefined): Promise<number | null> => {
  if (!userId) return null;
  const { sequelize } = await import("../../config/dbConnection");
  const one = async (sql: string, id: number): Promise<any> =>
    ((await sequelize.query(sql, { replacements: { id }, type: "SELECT" as any })) as any[])[0];

  const user = await one(`SELECT "id", "role" FROM "users" WHERE "id" = :id`, Number(userId));
  if (!user) return null;
  if (user.role === "admin") return findRootCompanyId(user.id);
  if (user.role === "manager") {
    const c = await one(`SELECT "id" FROM "companies" WHERE "managerId" = :id ORDER BY "id" LIMIT 1`, user.id);
    if (c) return Number(c.id);
  }
  let current = user;
  for (let hop = 0; hop < 20; hop++) {
    const creator = await one(
      `SELECT u."id", u."role" FROM "UserCreators" uc JOIN "users" u ON u."id" = uc."created_by_user_id"
        WHERE uc."user_id" = :id ORDER BY uc."created_by_user_id" LIMIT 1`,
      current.id
    );
    if (!creator) return isTeamRootRole(current.role) ? findRootCompanyId(current.id) : null;
    if (isTeamRootRole(creator.role)) return findRootCompanyId(creator.id);
    current = creator;
  }
  return null;
};
