import { Sequelize } from "sequelize";

/**
 * Chat: marks forwarded messages so the "Forwarded" label survives a reload
 * (WhatsApp-style). Defaults to false, so existing messages are unchanged.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "isForwarded" BOOLEAN NOT NULL DEFAULT FALSE;
  `);
}
