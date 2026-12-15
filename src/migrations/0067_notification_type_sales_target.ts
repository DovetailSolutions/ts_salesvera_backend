import { Sequelize } from "sequelize";

/**
 * Adds "sales_target" to the notifications.type enum so target assigned /
 * updated / reminder / achieved alerts go through the existing
 * sendNotification() pipeline (DB row + Socket.IO + Firebase push). Its own
 * file: Postgres can't run ALTER TYPE ... ADD VALUE with other DDL (see 0064).
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TYPE "enum_notifications_type" ADD VALUE IF NOT EXISTS 'sales_target';
  `);
}
