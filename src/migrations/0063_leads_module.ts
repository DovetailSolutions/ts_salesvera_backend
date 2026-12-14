import { Sequelize } from "sequelize";

/**
 * Leads (Basic CRM) module — see src/modules/lead/.
 *
 * Purely additive, safe for existing data:
 *   - users."leadsEnabled": per-employee switch for the Leads module (admin
 *     turns it on/off). Defaults to false, so nobody's app changes until an
 *     admin enables it. Read with raw SQL only (like "passwordChangedAt"),
 *     never added to the shared User model, so an un-migrated database keeps
 *     working.
 *   - leads, lead_products, lead_history: NEW tables. No existing table or row
 *     is altered.
 *
 * Keys:
 *   - leads."customerId" → meeting_users (a lead always belongs to an existing
 *     client; nothing in the app deletes clients, RESTRICT protects history).
 *   - leads."salesOrderId" → quotations (the sale order that won the lead),
 *     UNIQUE so one order can never win two leads.
 *   - lead_products."productId" → sub_categories ON DELETE SET NULL, with the
 *     item's name kept in "productName", so deleting an inventory item (or its
 *     category) works exactly as before and the lead keeps its history.
 *   - "requestKey" is an optional client-generated idempotency key: a create
 *     re-sent after a timeout finds the first lead instead of making a second.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "leadsEnabled" BOOLEAN NOT NULL DEFAULT false;

    CREATE TABLE IF NOT EXISTS "leads" (
      "id" SERIAL PRIMARY KEY,
      "companyId" INTEGER NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
      "ownerId" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
      "customerId" INTEGER NOT NULL REFERENCES "meeting_users"("id") ON DELETE RESTRICT,
      "createdBy" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
      "source" VARCHAR(20) CHECK ("source" IS NULL OR "source" IN ('walk_in', 'referral', 'call', 'visit', 'other')),
      "notes" TEXT,
      "nextFollowUpDate" DATE,
      "status" VARCHAR(20) NOT NULL DEFAULT 'new' CHECK ("status" IN ('new', 'contacted', 'interested', 'won', 'lost')),
      "salesOrderId" INTEGER UNIQUE REFERENCES "quotations"("id") ON DELETE SET NULL,
      "wonAt" TIMESTAMP WITH TIME ZONE,
      "requestKey" VARCHAR(64),
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS "leads_company_created_idx" ON "leads" ("companyId", "createdAt" DESC, "id" DESC);
    CREATE INDEX IF NOT EXISTS "leads_owner_idx" ON "leads" ("ownerId", "createdAt" DESC);
    CREATE INDEX IF NOT EXISTS "leads_company_status_idx" ON "leads" ("companyId", "status");
    CREATE INDEX IF NOT EXISTS "leads_customer_idx" ON "leads" ("customerId");
    CREATE INDEX IF NOT EXISTS "leads_followup_idx" ON "leads" ("companyId", "nextFollowUpDate") WHERE "nextFollowUpDate" IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS "leads_request_key_uq" ON "leads" ("companyId", "requestKey") WHERE "requestKey" IS NOT NULL;

    CREATE TABLE IF NOT EXISTS "lead_products" (
      "id" SERIAL PRIMARY KEY,
      "leadId" INTEGER NOT NULL REFERENCES "leads"("id") ON DELETE CASCADE,
      "productId" INTEGER REFERENCES "sub_categories"("id") ON DELETE SET NULL,
      "productName" VARCHAR(255) NOT NULL,
      "quantity" DECIMAL(14, 3) NOT NULL CHECK ("quantity" > 0),
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "lead_products_lead_idx" ON "lead_products" ("leadId");
    CREATE UNIQUE INDEX IF NOT EXISTS "lead_products_lead_product_uq" ON "lead_products" ("leadId", "productId") WHERE "productId" IS NOT NULL;

    CREATE TABLE IF NOT EXISTS "lead_history" (
      "id" SERIAL PRIMARY KEY,
      "leadId" INTEGER NOT NULL REFERENCES "leads"("id") ON DELETE CASCADE,
      "companyId" INTEGER NOT NULL,
      "event" VARCHAR(20) NOT NULL CHECK ("event" IN ('CREATED', 'STATUS_CHANGE', 'MOVED', 'UPDATED')),
      "oldValue" VARCHAR(255),
      "newValue" VARCHAR(255),
      "changedBy" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
      "meta" JSONB,
      "changedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "lead_history_lead_idx" ON "lead_history" ("leadId", "changedAt", "id");
  `);
}
