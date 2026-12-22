import { Sequelize } from "sequelize";

/**
 * Sales Target: managers set targets for their own team.
 * 0068 gave managers view + export only. Managers now also get
 * sales-target:create and :update (the manager template has them too, for
 * new managers). The service still limits a manager to their own team, and
 * to editing targets they created; an admin can take the permission away in
 * Roles & Permissions. Additive and idempotent.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    WITH grantor AS (
      SELECT id FROM "users" WHERE "role" = 'super_admin' ORDER BY id LIMIT 1
    )
    INSERT INTO "user_permissions" ("userId", "permissionId", "companyId", "grantedBy", "createdAt", "updatedAt")
    SELECT u.id, p.id, NULL, COALESCE((SELECT id FROM grantor), u.id), NOW(), NOW()
    FROM "users" u
    JOIN "permissions" p ON p."module" = 'sales-target' AND p."action" IN ('create', 'update')
    WHERE u."role" = 'manager'
      AND NOT EXISTS (SELECT 1 FROM "user_permissions" up WHERE up."userId" = u.id AND up."permissionId" = p.id);
  `);
}
