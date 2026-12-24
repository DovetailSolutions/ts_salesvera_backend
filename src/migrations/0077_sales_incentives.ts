import { Sequelize } from "sequelize";

/**
 * Sales targets v2 + incentives. Additive; reversible with down() (for test
 * databases: down() drops the new tables/columns and the rows that use the
 * new frequencies, so never run it on live data).
 *
 * users
 *   isSalesEligible     NULL = role default (employee / manager eligible);
 *                       backfilled TRUE for active employees and managers,
 *                       FALSE for everyone else. Only eligible people get
 *                       personal targets and personal incentives.
 * sales_targets
 *   periodType          + daily, half_yearly (FY H1 Apr–Sep / H2 Oct–Mar),
 *                       annual (FY Apr–Mar); column widened to VARCHAR(12).
 *                       Legacy rows keep their type (yearly = calendar year).
 *   targetType          + quantity, multi (quantity with amount/orders).
 *   scope               overall (default; all legacy rows) | product
 *   productMode         each (one target per product) | basket (combined)
 *   productKey          normalised sorted product ids ("12,45"; '' = overall),
 *                       part of the duplicate check.
 *   targetQuantity      quantity goal (product targets), NUMERIC(14,3)
 *   quantityUnit        its unit (all products of a quantity goal share it)
 * sales_target_products (targetId, productId)  productId = sub_categories.id
 * sales_target_batches  bulk assignment / challenge batches (idempotency key,
 *                       request, per-row result)
 * sales_incentive_rules        incentive rules and one-day challenges (typed
 *                              conditions / reward JSON, frozen on publish)
 * sales_incentive_recipients   frozen recipient list per rule
 * sales_incentive_state        current entitlement per rule × person × window
 * sales_incentive_entries      the ledger: every signed change (earning,
 *                              reversal, adjustment), idempotent by eventKey
 * sales_incentive_months       month close (finalised months keep postings;
 *                              later corrections post in the open month)
 * sales_incentive_notifications  once-only incentive notifications
 * permissions  incentive:view (own), incentive:view_team (team / company
 *              amounts), incentive:manage, sales-target:bulk_assign
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "isSalesEligible" BOOLEAN;
    UPDATE "users" SET "isSalesEligible" = ("role" IN ('employee', 'manager')) WHERE "isSalesEligible" IS NULL;

    ALTER TABLE "sales_targets" ALTER COLUMN "periodType" TYPE VARCHAR(12);
    ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "sales_targets_period_type_check";
    ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_period_type_check"
      CHECK ("periodType" IN ('daily', 'weekly', 'monthly', 'quarterly', 'half_yearly', 'annual', 'yearly', 'custom'));
    DO $$
    DECLARE c record;
    BEGIN
      FOR c IN SELECT conname FROM pg_constraint
                WHERE conrelid = 'sales_targets'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%targetType%'
      LOOP
        EXECUTE format('ALTER TABLE "sales_targets" DROP CONSTRAINT %I', c.conname);
      END LOOP;
    END $$;
    ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_target_type_check"
      CHECK ("targetType" IN ('amount', 'orders', 'both', 'quantity', 'multi'));

    ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "scope" VARCHAR(10) NOT NULL DEFAULT 'overall';
    ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "productMode" VARCHAR(10);
    ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "productKey" TEXT NOT NULL DEFAULT '';
    ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "targetQuantity" NUMERIC(14, 3);
    ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "quantityUnit" VARCHAR(30);
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sales_targets_scope_check') THEN
        ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_scope_check" CHECK (
          ("scope" = 'overall' AND "productKey" = '') OR ("scope" = 'product' AND "productKey" <> '' AND "productMode" IN ('each', 'basket')));
        ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_quantity_chk" CHECK ("targetQuantity" IS NULL OR "targetQuantity" > 0);
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS "sales_targets_dup_idx"
      ON "sales_targets" ("companyId", "periodType", "productKey", "employeeId", "teamManagerId") WHERE "status" = 'active';

    CREATE TABLE IF NOT EXISTS "sales_target_products" (
      "targetId"  INTEGER NOT NULL REFERENCES "sales_targets"("id") ON DELETE CASCADE,
      "productId" INTEGER NOT NULL,
      PRIMARY KEY ("targetId", "productId")
    );
    CREATE INDEX IF NOT EXISTS "sales_target_products_product_idx" ON "sales_target_products" ("productId");

    CREATE TABLE IF NOT EXISTS "sales_target_batches" (
      "id"             VARCHAR(40) PRIMARY KEY,
      "companyId"      INTEGER NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
      "kind"           VARCHAR(12) NOT NULL CHECK ("kind" IN ('targets', 'challenge')),
      "mode"           VARCHAR(12) NOT NULL CHECK ("mode" IN ('atomic', 'valid_only')),
      "idempotencyKey" VARCHAR(100) NOT NULL,
      "status"         VARCHAR(12) NOT NULL DEFAULT 'committed',
      "request"        JSONB NOT NULL,
      "result"         JSONB,
      "createdBy"      INTEGER NOT NULL REFERENCES "users"("id"),
      "createdAt"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT "sales_target_batches_once" UNIQUE ("companyId", "idempotencyKey")
    );

    CREATE TABLE IF NOT EXISTS "sales_incentive_rules" (
      "id"           SERIAL PRIMARY KEY,
      "companyId"    INTEGER NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
      "kind"         VARCHAR(12) NOT NULL CHECK ("kind" IN ('challenge', 'regular')),
      "name"         VARCHAR(150) NOT NULL,
      "description"  TEXT,
      "status"       VARCHAR(12) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'published', 'cancelled')),
      "periodType"   VARCHAR(12) NOT NULL,
      "startDate"    DATE NOT NULL,
      "endDate"      DATE NOT NULL,
      "windowMode"   VARCHAR(12) NOT NULL DEFAULT 'full_period' CHECK ("windowMode" IN ('full_period', 'from_launch')),
      "windowStart"  TIMESTAMPTZ,
      "windowEnd"    TIMESTAMPTZ,
      "productIds"   JSONB NOT NULL DEFAULT '[]',
      "productKey"   TEXT NOT NULL DEFAULT '',
      "conditions"   JSONB NOT NULL,
      "reward"       JSONB NOT NULL,
      "stacking"     VARCHAR(12) NOT NULL DEFAULT 'stack' CHECK ("stacking" IN ('stack', 'exclusive')),
      "version"      INTEGER NOT NULL DEFAULT 1,
      "batchId"      VARCHAR(40),
      "createdBy"    INTEGER NOT NULL REFERENCES "users"("id"),
      "publishedBy"  INTEGER REFERENCES "users"("id"),
      "publishedAt"  TIMESTAMPTZ,
      "cancelledBy"  INTEGER REFERENCES "users"("id"),
      "cancelledAt"  TIMESTAMPTZ,
      "createdAt"    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt"    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT "sales_incentive_rules_dates_chk" CHECK ("endDate" >= "startDate")
    );
    CREATE INDEX IF NOT EXISTS "sales_incentive_rules_company_idx" ON "sales_incentive_rules" ("companyId", "status", "startDate", "endDate");

    CREATE TABLE IF NOT EXISTS "sales_incentive_recipients" (
      "ruleId" INTEGER NOT NULL REFERENCES "sales_incentive_rules"("id") ON DELETE CASCADE,
      "userId" INTEGER NOT NULL REFERENCES "users"("id"),
      PRIMARY KEY ("ruleId", "userId")
    );
    CREATE INDEX IF NOT EXISTS "sales_incentive_recipients_user_idx" ON "sales_incentive_recipients" ("userId");

    CREATE TABLE IF NOT EXISTS "sales_incentive_state" (
      "ruleId"           INTEGER NOT NULL REFERENCES "sales_incentive_rules"("id") ON DELETE CASCADE,
      "userId"           INTEGER NOT NULL REFERENCES "users"("id"),
      "entitlementPaise" BIGINT NOT NULL DEFAULT 0,
      "qualifyingPaise"  BIGINT NOT NULL DEFAULT 0,
      "units"            NUMERIC(14, 3) NOT NULL DEFAULT 0,
      "orders"           INTEGER NOT NULL DEFAULT 0,
      "qualified"        BOOLEAN NOT NULL DEFAULT FALSE,
      "revision"         INTEGER NOT NULL DEFAULT 0,
      "updatedAt"        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY ("ruleId", "userId")
    );

    CREATE TABLE IF NOT EXISTS "sales_incentive_entries" (
      "id"              BIGSERIAL PRIMARY KEY,
      "companyId"       INTEGER NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
      "ruleId"          INTEGER NOT NULL REFERENCES "sales_incentive_rules"("id") ON DELETE CASCADE,
      "ruleVersion"     INTEGER NOT NULL,
      "userId"          INTEGER NOT NULL REFERENCES "users"("id"),
      "kind"            VARCHAR(12) NOT NULL CHECK ("kind" IN ('earning', 'reversal', 'adjustment')),
      "earningDate"     DATE NOT NULL,
      "postingMonth"    CHAR(7) NOT NULL,
      "priorPaise"      BIGINT NOT NULL,
      "newPaise"        BIGINT NOT NULL,
      "deltaPaise"      BIGINT NOT NULL,
      "qualifyingPaise" BIGINT NOT NULL DEFAULT 0,
      "orderIds"        JSONB NOT NULL DEFAULT '[]',
      "triggerOrderId"  INTEGER,
      "reason"          VARCHAR(200),
      "eventKey"        VARCHAR(200) NOT NULL,
      "actorId"         INTEGER REFERENCES "users"("id"),
      "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT "sales_incentive_entries_once" UNIQUE ("eventKey")
    );
    CREATE INDEX IF NOT EXISTS "sales_incentive_entries_user_idx" ON "sales_incentive_entries" ("companyId", "userId", "postingMonth");
    CREATE INDEX IF NOT EXISTS "sales_incentive_entries_rule_idx" ON "sales_incentive_entries" ("ruleId", "userId");

    CREATE TABLE IF NOT EXISTS "sales_incentive_months" (
      "companyId"   INTEGER NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
      "month"       CHAR(7) NOT NULL,
      "finalizedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "finalizedBy" INTEGER REFERENCES "users"("id"),
      PRIMARY KEY ("companyId", "month")
    );

    CREATE TABLE IF NOT EXISTS "sales_incentive_notifications" (
      "id"        SERIAL PRIMARY KEY,
      "ruleId"    INTEGER NOT NULL REFERENCES "sales_incentive_rules"("id") ON DELETE CASCADE,
      "userId"    INTEGER NOT NULL REFERENCES "users"("id"),
      "kind"      VARCHAR(20) NOT NULL,
      "key"       VARCHAR(60) NOT NULL,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT "sales_incentive_notifications_once" UNIQUE ("ruleId", "userId", "kind", "key")
    );

    INSERT INTO "permissions" ("module", "action", "description", "createdAt", "updatedAt")
    VALUES
      ('incentive', 'view',   'See incentive statements (employees: only their own; managers: their team)', NOW(), NOW()),
      ('incentive', 'view_team', 'See the incentive amounts of people in your team (managers) or company (admins)', NOW(), NOW()),
      ('incentive', 'manage', 'Create and publish incentive rules and one-day challenges', NOW(), NOW()),
      ('sales-target', 'bulk_assign', 'Assign targets to many people at once (bulk / spreadsheet)', NOW(), NOW())
    ON CONFLICT ("module", "action") DO NOTHING;

    WITH grantor AS (SELECT id FROM "users" WHERE "role" = 'super_admin' ORDER BY id LIMIT 1)
    INSERT INTO "user_permissions" ("userId", "permissionId", "companyId", "grantedBy", "createdAt", "updatedAt")
    SELECT u.id, p.id, NULL, COALESCE((SELECT id FROM grantor), u.id), NOW(), NOW()
      FROM "users" u
      JOIN "permissions" p ON
           (p."module" = 'incentive' AND p."action" = 'view' AND u."role" IN ('user', 'admin', 'manager', 'employee'))
        OR (p."module" = 'incentive' AND p."action" = 'view_team' AND u."role" IN ('user', 'admin', 'manager'))
        OR (p."module" = 'incentive' AND p."action" = 'manage' AND u."role" IN ('user', 'admin'))
        OR (p."module" = 'sales-target' AND p."action" = 'bulk_assign' AND u."role" IN ('user', 'admin'))
     WHERE NOT EXISTS (SELECT 1 FROM "user_permissions" up WHERE up."userId" = u.id AND up."permissionId" = p.id);
  `);
}

export async function down(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    DELETE FROM "user_permissions" WHERE "permissionId" IN (
      SELECT id FROM "permissions" WHERE ("module" = 'incentive') OR ("module" = 'sales-target' AND "action" = 'bulk_assign'));
    DELETE FROM "permissions" WHERE ("module" = 'incentive') OR ("module" = 'sales-target' AND "action" = 'bulk_assign');
    DROP TABLE IF EXISTS "sales_incentive_notifications";
    DROP TABLE IF EXISTS "sales_incentive_months";
    DROP TABLE IF EXISTS "sales_incentive_entries";
    DROP TABLE IF EXISTS "sales_incentive_state";
    DROP TABLE IF EXISTS "sales_incentive_recipients";
    DROP TABLE IF EXISTS "sales_incentive_rules";
    DROP TABLE IF EXISTS "sales_target_batches";
    DROP TABLE IF EXISTS "sales_target_products";
    DROP INDEX IF EXISTS "sales_targets_dup_idx";
    DELETE FROM "sales_targets" WHERE "periodType" IN ('daily', 'half_yearly', 'annual') OR "scope" = 'product' OR "targetType" IN ('quantity', 'multi');
    ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "sales_targets_scope_check";
    ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "sales_targets_quantity_chk";
    ALTER TABLE "sales_targets" DROP COLUMN IF EXISTS "quantityUnit";
    ALTER TABLE "sales_targets" DROP COLUMN IF EXISTS "targetQuantity";
    ALTER TABLE "sales_targets" DROP COLUMN IF EXISTS "productKey";
    ALTER TABLE "sales_targets" DROP COLUMN IF EXISTS "productMode";
    ALTER TABLE "sales_targets" DROP COLUMN IF EXISTS "scope";
    ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "sales_targets_target_type_check";
    ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_target_type_check" CHECK ("targetType" IN ('amount', 'orders', 'both'));
    ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "sales_targets_period_type_check";
    ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_period_type_check"
      CHECK ("periodType" IN ('weekly', 'monthly', 'quarterly', 'yearly', 'custom'));
    ALTER TABLE "sales_targets" ALTER COLUMN "periodType" TYPE VARCHAR(10);
    ALTER TABLE "users" DROP COLUMN IF EXISTS "isSalesEligible";
  `);
}
