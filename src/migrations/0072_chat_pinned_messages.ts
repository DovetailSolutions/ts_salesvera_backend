import { Sequelize } from "sequelize";

/**
 * Chat: WhatsApp-style pinned messages. Up to 3 active pins per chat (the
 * server replaces the oldest), each for 24 hours / 7 days / 30 days.
 * Pins go away with their message or chat (ON DELETE CASCADE). New table only.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "chat_pinned_messages" (
      "id"         SERIAL PRIMARY KEY,
      "chatRoomId" INTEGER NOT NULL REFERENCES "chat_rooms"("id") ON DELETE CASCADE,
      "messageId"  INTEGER NOT NULL REFERENCES "messages"("id") ON DELETE CASCADE,
      "pinnedBy"   INTEGER NOT NULL,
      "expiresAt"  TIMESTAMP WITH TIME ZONE NOT NULL,
      "createdAt"  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      CONSTRAINT "chat_pinned_messages_room_message_uq" UNIQUE ("chatRoomId", "messageId")
    );
    CREATE INDEX IF NOT EXISTS "chat_pinned_messages_room_idx" ON "chat_pinned_messages" ("chatRoomId", "expiresAt");
  `);
}
