import { Sequelize } from "sequelize";

/**
 * Inventory items (sub_categories): product vs service, and photos.
 * Additive and safe to re-run; no existing row is changed.
 *
 *   itemType  'product' | 'service' | NULL. NULL = not chosen yet: the app
 *             treats an item that tracks stock as a product and every other
 *             item as a service (exactly how they behave today). A service
 *             can never track stock (enforced by the API).
 *   images    JSONB array of { id, key, url, name, size, contentType,
 *             uploadedAt, uploadedBy } — files live in DO Spaces under
 *             salesvera/inventory/<itemId>/. Default [] (no photos).
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`ALTER TABLE "sub_categories" ADD COLUMN IF NOT EXISTS "itemType" VARCHAR(10) NULL;`);
  await sequelize.query(`ALTER TABLE "sub_categories" ADD COLUMN IF NOT EXISTS "images" JSONB NOT NULL DEFAULT '[]'::jsonb;`);
  await sequelize.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sub_categories_itemType_check') THEN
        ALTER TABLE "sub_categories"
          ADD CONSTRAINT "sub_categories_itemType_check" CHECK ("itemType" IS NULL OR "itemType" IN ('product', 'service'));
      END IF;
    END $$;
  `);
}

export async function down(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`ALTER TABLE "sub_categories" DROP CONSTRAINT IF EXISTS "sub_categories_itemType_check";`);
  await sequelize.query(`ALTER TABLE "sub_categories" DROP COLUMN IF EXISTS "images";`);
  await sequelize.query(`ALTER TABLE "sub_categories" DROP COLUMN IF EXISTS "itemType";`);
}
