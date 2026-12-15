import { Sequelize } from "sequelize";

/**
 * messages."editedAt": set when the sender edits the text of a message
 * (WhatsApp-style, within 15 minutes of sending). NULL = never edited.
 * Additive and idempotent.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "editedAt" TIMESTAMP WITH TIME ZONE;
  `);
}
