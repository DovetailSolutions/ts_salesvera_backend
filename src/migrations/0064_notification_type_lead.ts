import { Sequelize } from "sequelize";

/**
 * Adds "lead" to the notifications.type enum so the existing
 * sendNotification() pipeline (DB row + Socket.IO + Firebase push) carries
 * Leads events (lead assigned / moved). Its own file because Postgres can't
 * run ALTER TYPE ... ADD VALUE in the same batch as other DDL (see 0016/0022).
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TYPE "enum_notifications_type" ADD VALUE IF NOT EXISTS 'lead';
  `);
}
