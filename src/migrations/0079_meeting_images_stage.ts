import { Sequelize } from "sequelize";

/**
 * Meeting-out attachments.
 *
 * meeting_images already stores the photos attached when a meeting is CREATED
 * (meeting-in). This adds a `stage` column so the same table can also hold the
 * photos an employee attaches when they END a meeting (meeting-out), without
 * mixing the two up.
 *
 *   stage  'in' | 'out'. Every existing row was captured at meeting creation,
 *          so it defaults to 'in' — no existing row changes meaning.
 *
 * Additive and safe to re-run.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(
    `ALTER TABLE "meeting_images" ADD COLUMN IF NOT EXISTS "stage" VARCHAR(10) NOT NULL DEFAULT 'in';`
  );
  await sequelize.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'meeting_images_stage_check') THEN
        ALTER TABLE "meeting_images"
          ADD CONSTRAINT "meeting_images_stage_check" CHECK ("stage" IN ('in', 'out'));
      END IF;
    END $$;
  `);
}

export async function down(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`ALTER TABLE "meeting_images" DROP CONSTRAINT IF EXISTS "meeting_images_stage_check";`);
  await sequelize.query(`ALTER TABLE "meeting_images" DROP COLUMN IF EXISTS "stage";`);
}
