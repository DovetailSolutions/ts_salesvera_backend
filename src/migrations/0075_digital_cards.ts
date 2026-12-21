import { Sequelize } from "sequelize";

/**
 * Digital business card (QR) — one card per user.
 *
 *   digital_cards   the card behind a user's QR code: a random public code
 *                   (the QR opens /card/<code>), what the public page shows
 *                   and simple counters (views, contacts shared).
 *
 * Also allows the new lead source 'qr_scan': a visitor who shares their
 * contact on the card page becomes a client + lead of the card's owner.
 * Safe to re-run.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "digital_cards" (
      "id" SERIAL PRIMARY KEY,
      "userId" INTEGER NOT NULL UNIQUE REFERENCES "users"("id") ON DELETE CASCADE,
      "companyId" INTEGER,
      "code" VARCHAR(24) NOT NULL UNIQUE,
      "enabled" BOOLEAN NOT NULL DEFAULT TRUE,
      "jobTitle" VARCHAR(100),
      "bio" VARCHAR(300),
      "showPhone" BOOLEAN NOT NULL DEFAULT TRUE,
      "showEmail" BOOLEAN NOT NULL DEFAULT TRUE,
      "website" VARCHAR(255),
      "viewCount" INTEGER NOT NULL DEFAULT 0,
      "contactCount" INTEGER NOT NULL DEFAULT 0,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );
  `);

  // leads.source: the CHECK from 0063 (auto-named) is replaced by one that
  // also allows 'qr_scan'.
  await sequelize.query(`
    DO $$
    DECLARE c record;
    BEGIN
      FOR c IN
        SELECT con.conname FROM pg_constraint con
          JOIN pg_class rel ON rel.oid = con.conrelid
         WHERE rel.relname = 'leads' AND con.contype = 'c'
           AND pg_get_constraintdef(con.oid) ILIKE '%source%'
      LOOP
        EXECUTE format('ALTER TABLE "leads" DROP CONSTRAINT %I', c.conname);
      END LOOP;
    END $$;
  `);
  await sequelize.query(`
    ALTER TABLE "leads" ADD CONSTRAINT "leads_source_check"
      CHECK ("source" IS NULL OR "source" IN ('walk_in', 'referral', 'call', 'visit', 'other', 'qr_scan'));
  `);
}
