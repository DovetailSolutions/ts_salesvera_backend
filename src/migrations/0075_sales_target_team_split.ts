import { Sequelize } from "sequelize";

/**
 * Sales Target: splitting a team target between the team's members.
 *   distribution    on a team target: 'equal' (split evenly when it is set) or
 *                   'manager' (the team's manager decides each member's share).
 *                   NULL = not split (team targets created before this).
 *   parentTargetId  on a member's share: the team target it was split from.
 * Additive only; existing rows are untouched.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "distribution" VARCHAR(10);
    ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "parentTargetId" INTEGER REFERENCES "sales_targets"("id") ON DELETE CASCADE;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sales_targets_distribution_check') THEN
        ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_distribution_check"
          CHECK ("distribution" IS NULL OR ("assignmentType" = 'team' AND "distribution" IN ('equal', 'manager')));
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS "sales_targets_parent_idx" ON "sales_targets" ("parentTargetId") WHERE "parentTargetId" IS NOT NULL;
  `);
}
