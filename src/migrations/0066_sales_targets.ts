import { Sequelize } from "sequelize";

/**
 * Sales Target Management (modules/salesTarget). New tables only — nothing
 * existing is altered.
 *
 *   sales_targets               one target for one employee, or for a
 *                               manager's team (teamManagerId). Achievement is
 *                               NOT stored here: it is always derived from the
 *                               sale orders (quotations) — see salesTarget.service.
 *   sales_target_orders         contribution ledger: which accepted sale order
 *                               counted towards which target, for how much,
 *                               and when it stopped counting (reversedAt).
 *                               UNIQUE (targetId, quotationId) → never twice.
 *   sales_target_history        audit trail of every change (old/new values).
 *   sales_target_notifications  one row per notification already sent, so a
 *                               reminder / "achieved" alert is never repeated.
 *
 * Idempotent (IF NOT EXISTS everywhere).
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "sales_targets" (
      "id"               SERIAL PRIMARY KEY,
      "companyId"        INTEGER NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
      "name"             VARCHAR(150) NOT NULL,
      "targetType"       VARCHAR(10)  NOT NULL CHECK ("targetType" IN ('amount', 'orders', 'both')),
      "periodType"       VARCHAR(10)  NOT NULL CHECK ("periodType" IN ('monthly', 'quarterly', 'yearly', 'custom')),
      "startDate"        DATE NOT NULL,
      "endDate"          DATE NOT NULL,
      "assignmentType"   VARCHAR(10)  NOT NULL CHECK ("assignmentType" IN ('employee', 'team')),
      "employeeId"       INTEGER REFERENCES "users"("id"),
      "teamManagerId"    INTEGER REFERENCES "users"("id"),
      "targetAmount"     NUMERIC(14, 2),
      "targetOrderCount" INTEGER,
      "description"      TEXT,
      "status"           VARCHAR(10)  NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'cancelled')),
      "batchId"          VARCHAR(40),
      "createdBy"        INTEGER NOT NULL REFERENCES "users"("id"),
      "updatedBy"        INTEGER REFERENCES "users"("id"),
      "createdAt"        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt"        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT "sales_targets_dates_chk" CHECK ("endDate" >= "startDate"),
      CONSTRAINT "sales_targets_amount_chk" CHECK ("targetAmount" IS NULL OR "targetAmount" >= 0),
      CONSTRAINT "sales_targets_orders_chk" CHECK ("targetOrderCount" IS NULL OR "targetOrderCount" >= 0),
      CONSTRAINT "sales_targets_assignee_chk" CHECK (
        ("assignmentType" = 'employee' AND "employeeId" IS NOT NULL AND "teamManagerId" IS NULL) OR
        ("assignmentType" = 'team' AND "teamManagerId" IS NOT NULL AND "employeeId" IS NULL))
    );
    CREATE INDEX IF NOT EXISTS "sales_targets_company_idx"  ON "sales_targets" ("companyId", "status", "startDate", "endDate");
    CREATE INDEX IF NOT EXISTS "sales_targets_employee_idx" ON "sales_targets" ("employeeId") WHERE "employeeId" IS NOT NULL;
    CREATE INDEX IF NOT EXISTS "sales_targets_team_idx"     ON "sales_targets" ("teamManagerId") WHERE "teamManagerId" IS NOT NULL;

    CREATE TABLE IF NOT EXISTS "sales_target_orders" (
      "id"             SERIAL PRIMARY KEY,
      "targetId"       INTEGER NOT NULL REFERENCES "sales_targets"("id") ON DELETE CASCADE,
      "quotationId"    INTEGER NOT NULL REFERENCES "quotations"("id") ON DELETE CASCADE,
      "employeeId"     INTEGER NOT NULL REFERENCES "users"("id"),
      "creditedAmount" NUMERIC(14, 2) NOT NULL DEFAULT 0,
      "creditedAt"     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "reversedAt"     TIMESTAMPTZ,
      "reverseReason"  VARCHAR(60),
      "updatedAt"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT "sales_target_orders_once" UNIQUE ("targetId", "quotationId")
    );
    CREATE INDEX IF NOT EXISTS "sales_target_orders_quotation_idx" ON "sales_target_orders" ("quotationId");

    CREATE TABLE IF NOT EXISTS "sales_target_history" (
      "id"            SERIAL PRIMARY KEY,
      "targetId"      INTEGER NOT NULL REFERENCES "sales_targets"("id") ON DELETE CASCADE,
      "action"        VARCHAR(20) NOT NULL,
      "previousValue" JSONB,
      "newValue"      JSONB,
      "changedBy"     INTEGER REFERENCES "users"("id"),
      "changedAt"     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS "sales_target_history_target_idx" ON "sales_target_history" ("targetId", "changedAt");

    CREATE TABLE IF NOT EXISTS "sales_target_notifications" (
      "id"       SERIAL PRIMARY KEY,
      "targetId" INTEGER NOT NULL REFERENCES "sales_targets"("id") ON DELETE CASCADE,
      "userId"   INTEGER NOT NULL REFERENCES "users"("id"),
      "kind"     VARCHAR(20) NOT NULL,
      "key"      VARCHAR(60) NOT NULL DEFAULT '',
      "sentAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT "sales_target_notifications_once" UNIQUE ("targetId", "userId", "kind", "key")
    );
  `);
}
