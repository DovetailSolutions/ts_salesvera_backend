import { Sequelize } from "sequelize";

/**
 * Sales Target: weekly targets (spec: weekly, monthly or quarterly; weeks run
 * Monday to Sunday). Widens the periodType check on sales_targets to allow
 * 'weekly'. 0066 created that check without a name, so it is found by its
 * definition and replaced. Existing rows are untouched.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    DO $$
    DECLARE c record;
    BEGIN
      FOR c IN
        SELECT conname FROM pg_constraint
         WHERE conrelid = 'sales_targets'::regclass AND contype = 'c'
           AND pg_get_constraintdef(oid) LIKE '%periodType%'
      LOOP
        EXECUTE format('ALTER TABLE "sales_targets" DROP CONSTRAINT %I', c.conname);
      END LOOP;
    END $$;
    ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_period_type_check"
      CHECK ("periodType" IN ('weekly', 'monthly', 'quarterly', 'yearly', 'custom'));
  `);
}
