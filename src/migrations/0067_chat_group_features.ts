import { Sequelize } from "sequelize";

/**
 * Group chat features:
 *
 *   - message_reactions: one emoji reaction per member per message
 *     (WhatsApp rule: reacting again with another emoji replaces it).
 *     Removed with the message (ON DELETE CASCADE).
 *   - chat_participants."isPinned" / "isMuted": per-member pin and mute for a
 *     group. The app already sent pinGroup, but the server had no handler and
 *     nowhere to store it.
 *   - Group admins: chat_participants.role existed but nobody was ever made
 *     admin. Backfill: each group's creator becomes admin; groups with no
 *     admin after that (creator left, or createdBy unknown) get their
 *     longest-standing member as admin.
 *
 * Additive and idempotent.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "message_reactions" (
      "id" SERIAL PRIMARY KEY,
      "messageId" INTEGER NOT NULL REFERENCES "messages"("id") ON DELETE CASCADE,
      "userId" INTEGER NOT NULL,
      "emoji" VARCHAR(32) NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      UNIQUE ("messageId", "userId")
    );
  `);
  await sequelize.query(`
    CREATE INDEX IF NOT EXISTS "message_reactions_message_id" ON "message_reactions" ("messageId");
  `);

  await sequelize.query(`
    ALTER TABLE "chat_participants"
      ADD COLUMN IF NOT EXISTS "isPinned" BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS "isMuted" BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  // Creator of each group -> admin.
  await sequelize.query(`
    UPDATE "chat_participants" cp
       SET "role" = 'admin'
      FROM "chat_rooms" r
     WHERE r.id = cp."chatRoomId" AND r."type" = 'group'
       AND r."createdBy" IS NOT NULL AND cp."userId" = r."createdBy";
  `);

  // Groups still without an admin -> earliest member becomes admin.
  await sequelize.query(`
    UPDATE "chat_participants" cp
       SET "role" = 'admin'
     WHERE cp.id IN (
       SELECT DISTINCT ON (p."chatRoomId") p.id
         FROM "chat_participants" p
         JOIN "chat_rooms" r ON r.id = p."chatRoomId" AND r."type" = 'group'
        WHERE NOT EXISTS (
          SELECT 1 FROM "chat_participants" a
           WHERE a."chatRoomId" = p."chatRoomId" AND a."role" = 'admin'
        )
        ORDER BY p."chatRoomId", p."createdAt", p.id
     );
  `);
}
