import { Sequelize } from "sequelize";

/**
 * chat_participants."lastReadAt": when each member last read a group.
 *
 * Group unread counts used messages.status, a single flag per message: the
 * first member to read a group message marked it seen for everyone, so every
 * other member's unread badge for that group dropped to 0. Unread for a group
 * is now "messages from others newer than my lastReadAt".
 *
 * Existing rows start at NOW(), so nobody gets a flood of old messages counted
 * as unread after deploy. Rows added later stay NULL until the member first
 * opens the group; the code then counts from when they joined (createdAt).
 *
 * Additive and idempotent.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TABLE "chat_participants"
      ADD COLUMN IF NOT EXISTS "lastReadAt" TIMESTAMP WITH TIME ZONE;
  `);
  await sequelize.query(`
    UPDATE "chat_participants" SET "lastReadAt" = NOW() WHERE "lastReadAt" IS NULL;
  `);
}
