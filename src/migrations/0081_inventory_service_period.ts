import { Sequelize } from "sequelize";

/**
 * Inventory services: how often they are billed.
 *
 *   servicePeriod  'monthly' | 'quarterly' | 'half_yearly' | 'yearly' | NULL.
 *                  Only for items with itemType 'service' (enforced by the
 *                  API); NULL for products and for services saved before this.
 *
 * Additive and safe to re-run; no existing row is changed.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`ALTER TABLE "sub_categories" ADD COLUMN IF NOT EXISTS "servicePeriod" VARCHAR(12) NULL;`);
  await sequelize.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sub_categories_servicePeriod_check') THEN
        ALTER TABLE "sub_categories"
          ADD CONSTRAINT "sub_categories_servicePeriod_check"
          CHECK ("servicePeriod" IS NULL OR "servicePeriod" IN ('monthly', 'quarterly', 'half_yearly', 'yearly'));
      END IF;
    END $$;
  `);
}

export async function down(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`ALTER TABLE "sub_categories" DROP CONSTRAINT IF EXISTS "sub_categories_servicePeriod_check";`);
  await sequelize.query(`ALTER TABLE "sub_categories" DROP COLUMN IF EXISTS "servicePeriod";`);
}
