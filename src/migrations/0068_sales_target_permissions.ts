import { Sequelize } from "sequelize";

/**
 * sales-target:view / create / update / export (Roles & Permissions).
 *
 * Backfill — the module is new, so this decides who starts with what:
 *   - owners ("user") and admins: all four;
 *   - managers: view and export only. Creating or editing team targets is
 *     NOT given automatically — an admin grants sales-target:create/update
 *     to a manager explicitly;
 *   - employees: view (their own target, mobile app only).
 *
 * Additive and idempotent.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    INSERT INTO "permissions" ("module", "action", "description", "createdAt", "updatedAt")
    VALUES
      ('sales-target', 'view',   'View sales targets and achievement (employees: only their own)', NOW(), NOW()),
      ('sales-target', 'create', 'Create and assign sales targets (managers: only to their own team)', NOW(), NOW()),
      ('sales-target', 'update', 'Edit or cancel sales targets (managers: only targets they created)', NOW(), NOW()),
      ('sales-target', 'export', 'Export sales target reports to Excel', NOW(), NOW())
    ON CONFLICT ("module", "action") DO NOTHING;

    WITH grantor AS (
      SELECT id FROM "users" WHERE "role" = 'super_admin' ORDER BY id LIMIT 1
    )
    INSERT INTO "user_permissions" ("userId", "permissionId", "companyId", "grantedBy", "createdAt", "updatedAt")
    SELECT u.id, p.id, NULL, COALESCE((SELECT id FROM grantor), u.id), NOW(), NOW()
    FROM "users" u
    JOIN "permissions" p ON p."module" = 'sales-target'
     AND (u."role" IN ('user', 'admin')
          OR (u."role" = 'manager' AND p."action" IN ('view', 'export'))
          OR (u."role" = 'employee' AND p."action" = 'view'))
    WHERE NOT EXISTS (
      SELECT 1 FROM "user_permissions" up WHERE up."userId" = u.id AND up."permissionId" = p.id
    );
  `);
}
