import { Sequelize } from "sequelize";

/**
 * lead:view / create / update / move / export — Leads (Basic CRM) in the
 * permissions screens. Before this, access came only from the role (plus the
 * per-employee Leads Access switch), so everybody is backfilled with what they
 * can do today and nobody loses anything:
 *
 *   - owners ("user"), admins and managers: all five;
 *   - employees: view, create, update (moving and exporting were never theirs).
 *     The Leads Access switch (users."leadsEnabled") still decides whether an
 *     employee has Leads at all, so this does not turn Leads on for anyone.
 *
 * Additive and idempotent. MUST run before the code that checks these
 * permissions is started, otherwise every Leads API answers 403.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    INSERT INTO "permissions" ("module", "action", "description", "createdAt", "updatedAt")
    VALUES
      ('lead', 'view',   'View leads and the lead dashboard', NOW(), NOW()),
      ('lead', 'create', 'Add new leads', NOW(), NOW()),
      ('lead', 'update', 'Edit leads, change their status and create a sales order from a lead', NOW(), NOW()),
      ('lead', 'move',   'Move a lead to another owner (admin and manager only)', NOW(), NOW()),
      ('lead', 'export', 'Export leads to Excel (admin and manager only)', NOW(), NOW())
    ON CONFLICT ("module", "action") DO NOTHING;

    -- Recorded as granted by the platform (first super admin); grantedBy is NOT NULL.
    WITH grantor AS (
      SELECT id FROM "users" WHERE "role" = 'super_admin' ORDER BY id LIMIT 1
    )
    INSERT INTO "user_permissions" ("userId", "permissionId", "companyId", "grantedBy", "createdAt", "updatedAt")
    SELECT u.id, p.id, NULL, COALESCE((SELECT id FROM grantor), u.id), NOW(), NOW()
    FROM "users" u
    JOIN "permissions" p ON p."module" = 'lead'
     AND (u."role" IN ('user', 'admin', 'manager')
          OR (u."role" = 'employee' AND p."action" IN ('view', 'create', 'update')))
    WHERE NOT EXISTS (
      SELECT 1 FROM "user_permissions" up WHERE up."userId" = u.id AND up."permissionId" = p.id
    );
  `);
}
