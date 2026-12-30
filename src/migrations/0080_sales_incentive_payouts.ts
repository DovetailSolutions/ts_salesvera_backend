import { Sequelize } from "sequelize";

/**
 * Incentive payments ("Mark paid").
 *
 * sales_incentive_payouts  one row per payment an admin / owner records for a
 *                          person's FINALISED incentive month: amount (paise),
 *                          date, method, reference, note. A wrong payment is
 *                          reversed (reversedAt / reversedBy / reverseReason),
 *                          never deleted, so the history stays.
 *
 * The incentive ledger (sales_incentive_entries) is not touched: what was
 * earned stays as it is; this table only records what was handed over.
 * Additive and safe to re-run.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "sales_incentive_payouts" (
      "id"            BIGSERIAL PRIMARY KEY,
      "companyId"     INTEGER NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
      "userId"        INTEGER NOT NULL REFERENCES "users"("id"),
      "month"         VARCHAR(7) NOT NULL CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
      "amountPaise"   BIGINT NOT NULL CHECK ("amountPaise" > 0),
      "paidOn"        DATE NOT NULL,
      "method"        VARCHAR(10) NOT NULL CHECK ("method" IN ('bank', 'upi', 'cash', 'salary', 'other')),
      "reference"     VARCHAR(100),
      "note"          TEXT,
      "paidBy"        INTEGER NOT NULL REFERENCES "users"("id"),
      "createdAt"     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "reversedAt"    TIMESTAMPTZ,
      "reversedBy"    INTEGER REFERENCES "users"("id"),
      "reverseReason" TEXT,
      CONSTRAINT "sales_incentive_payouts_reversal_chk" CHECK (("reversedAt" IS NULL) = ("reversedBy" IS NULL))
    );
    CREATE INDEX IF NOT EXISTS "sales_incentive_payouts_month_idx" ON "sales_incentive_payouts" ("companyId", "month");
    CREATE INDEX IF NOT EXISTS "sales_incentive_payouts_user_idx" ON "sales_incentive_payouts" ("companyId", "userId");
  `);
}

export async function down(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`DROP TABLE IF EXISTS "sales_incentive_payouts";`);
}
