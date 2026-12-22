import { Sequelize } from "sequelize";

// ============================================================
// Additive, standalone schema changes for the dynamic per-company
// leave-type wiring (attendance/leave records linked to the specific
// CompanyLeave type that caused them, plus a per-type balance table).
//
// Deliberately NOT folded into ensureColumns/fixConstraints/
// ensureDataIntegrity/connectDB in dbConnection.ts — those bodies are
// frozen (interleaved with Tally-table DDL). This runs as its own step,
// called from server.ts after connectDB() resolves, so it can evolve
// independently without touching frozen code. Every statement is
// idempotent (IF NOT EXISTS) so it's safe to run on every boot.
// ============================================================
export const ensureLeaveTypeSchema = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    ALTER TABLE "attendance"
      ADD COLUMN IF NOT EXISTS "companyLeaveId" INTEGER REFERENCES "company_leaves"("id") ON DELETE SET NULL;
  `);

  await sequelize.query(`
    ALTER TABLE "leave_requests"
      ADD COLUMN IF NOT EXISTS "companyLeaveId" INTEGER REFERENCES "company_leaves"("id") ON DELETE SET NULL;
  `);

  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "employee_leave_type_balances" (
      "id" SERIAL PRIMARY KEY,
      "employeeId" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "companyLeaveId" INTEGER NOT NULL REFERENCES "company_leaves"("id") ON DELETE CASCADE,
      "year" INTEGER NOT NULL,
      "allocated" INTEGER NOT NULL DEFAULT 0,
      "used" INTEGER NOT NULL DEFAULT 0,
      "assignedBy" INTEGER REFERENCES "users"("id"),
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE ("employeeId", "companyLeaveId", "year")
    );
  `);

  // Days rolled over from the prior year's unused balance, capped at that
  // leave type's own CompanyLeave.carryForwardLimit — kept separate from
  // "allocated" so it stays visible (and isn't silently overwritten) when an
  // admin later re-assigns this year's allocation. Computed once, lazily,
  // the first time a given (employee, type, year) balance row is created —
  // see resolveLeaveTypeBalance in leave.service.ts.
  await sequelize.query(`
    ALTER TABLE "employee_leave_type_balances"
      ADD COLUMN IF NOT EXISTS "carriedForward" INTEGER NOT NULL DEFAULT 0;
  `);

  console.log("Leave-type schema extensions ensured (companyLeaveId columns + employee_leave_type_balances table + carriedForward)");
};

// ============================================================
// Human-facing employee code ("EMP00001") for every user (employee,
// manager, admin, and "user"/company-owner alike) — a Postgres GENERATED
// ALWAYS column derived from the row's own `id`, so it's automatically
// present for every existing user (computed once when this column is added)
// and every future one (computed at insert time), with zero backend code
// needed at any of the app's several User.create() call sites to set it —
// there's nothing to forget to wire up. Purely a display/lookup alias
// (bulk attendance CSV, employee tables); internal FKs keep using `id`.
// ============================================================
export const ensureEmployeeCode = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    ALTER TABLE "users"
      ADD COLUMN IF NOT EXISTS "employeeCode" VARCHAR(20)
      GENERATED ALWAYS AS ('EMP' || LPAD(id::text, 5, '0')) STORED;
  `);

  await sequelize.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS "users_employee_code_idx" ON "users" ("employeeCode");
  `);

  console.log("Employee code ensured (users.employeeCode, generated from id)");
};

// ============================================================
// Per-user notification mute preferences — the Settings module's "My
// Preferences" tab. Only chat/task/meeting are individually mutable;
// "system"/"other" notifications (e.g. security/account alerts) always go
// through, so there's no notifySystem/notifyOther column.
// ============================================================
export const ensureNotificationPreferences = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    ALTER TABLE "users"
      ADD COLUMN IF NOT EXISTS "notifyChat" BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS "notifyTask" BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS "notifyMeeting" BOOLEAN NOT NULL DEFAULT true;
  `);

  console.log("Notification preferences ensured (users.notifyChat/notifyTask/notifyMeeting)");
};

// ============================================================
// Chat group ownership — "createdBy" identifies who created a group room, so
// deleteGroup (Notigication/chat.ts) can restrict the destructive "delete
// for everyone" action to that person instead of any member. Nullable and
// backfilled to nothing on purpose: existing groups predate this column and
// have no recorded creator, so deleteGroup treats a NULL createdBy as the
// pre-existing "any member may delete" behavior — this only tightens
// deletion on groups created AFTER this ships, never revokes access anyone
// already has on a group that's currently working.
// ============================================================
export const ensureChatRoomOwnership = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    ALTER TABLE "chat_rooms"
      ADD COLUMN IF NOT EXISTS "createdBy" INTEGER REFERENCES "users"("id") ON DELETE SET NULL;
  `);

  console.log("Chat room ownership ensured (chat_rooms.createdBy)");
};

// ============================================================
// Per-user branch-list visibility toggle — admin-configurable per employee
// (User Management page), default OFF. When off, that employee's own
// self-service profile (GET /api/getprofile) omits the company's full
// branch list from profile.company.branches (previously always included
// for every role with no gating at all); when on, they see it. Every other
// role's profile is unaffected — this only ever gates the branch list on a
// employee's OWN profile fetch.
// ============================================================
export const ensureBranchVisibilityToggle = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    ALTER TABLE "users"
      ADD COLUMN IF NOT EXISTS "canViewAllBranches" BOOLEAN NOT NULL DEFAULT false;
  `);

  console.log("Branch visibility toggle ensured (users.canViewAllBranches)");
};

// ============================================================
// Company branding images — companyProfileImg, companyStampImg,
// companySignatureImg. Nullable columns for storing S3/Spaces image URLs.
// ============================================================
export const ensureCompanyBrandingColumns = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    ALTER TABLE "companies"
      ADD COLUMN IF NOT EXISTS "companyProfileImg" TEXT,
      ADD COLUMN IF NOT EXISTS "companyStampImg" TEXT,
      ADD COLUMN IF NOT EXISTS "companySignatureImg" TEXT;
  `);

  console.log("Company branding columns ensured (companies.companyProfileImg/companyStampImg/companySignatureImg)");
};


export const ensureUserGeoFencingColumns = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    ALTER TABLE "user_geo_fencing"
      ADD COLUMN IF NOT EXISTS "locationName" TEXT,
      ADD COLUMN IF NOT EXISTS "landmark" TEXT,
      ADD COLUMN IF NOT EXISTS "address" TEXT,
      ADD COLUMN IF NOT EXISTS "city" TEXT;
  `);

  console.log("User geo-fencing human-readable columns ensured (locationName, landmark, address, city)");
};

// ============================================================
// Single Tally masters table for all master types (ledgers, groups,
// stock groups, units, godowns, voucher types, cost centres, currencies).
// Enforces UNIQUE ("user_id", "company_guid", "master_type", "tally_guid")
// at the database level for idempotency.
// ============================================================
// ============================================================
// Employee "Additional Details" — SalaryBox bulk-import spreadsheet fields
// with no home anywhere else in the schema (job title, addresses, gender,
// PF/ESI/UAN/Aadhaar/PAN, guardian, emergency contact, education, laptop/
// asset info, etc.). One row per user, PK = userId. See
// app/model/employeeExtraDetails.ts for the full column list/typing and
// modules/employeeProfile for the API surface. Deliberately explicit typed
// columns rather than a generic key-value table — see that model file's
// header comment for the reasoning.
// ============================================================
export const ensureEmployeeExtraDetailsSchema = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "employee_extra_details" (
      "userId" INTEGER PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
      "companyId" INTEGER,
      "countryCode" TEXT,
      "personalEmail" TEXT,
      "officialEmail" TEXT,
      "dateOfJoining" DATE,
      "employeeIdExternal" TEXT,
      "jobTitle" TEXT,
      "employeeType" TEXT,
      "currentAddress" TEXT,
      "permanentAddress" TEXT,
      "gender" TEXT,
      "maritalStatus" TEXT,
      "bloodGroup" TEXT,
      "pfAccountNumber" TEXT,
      "esiAccountNumber" TEXT,
      "uan" TEXT,
      "aadhaarNumber" TEXT,
      "panNumber" TEXT,
      "guardianName" TEXT,
      "emergencyContactName" TEXT,
      "emergencyContactCountryCode" TEXT,
      "emergencyContactPhone" TEXT,
      "emergencyContactRelationship" TEXT,
      "emergencyContactAddress" TEXT,
      "educationalQualification" TEXT,
      "incrementAmount" DECIMAL(12,2),
      "grade" TEXT,
      "maintenanceFee" DECIMAL(12,2),
      "laptopSerialNumber" TEXT,
      "mobileSerialNumber" TEXT,
      "houseNumber" TEXT,
      "lockerNumber" TEXT,
      "staff" TEXT,
      "stationary" TEXT,
      "worker" TEXT,
      "laptops" TEXT,
      "juniorManager" TEXT,
      "upiDetails" TEXT,
      "contractVendorName" TEXT,
      "businessUnit" TEXT,
      "assets" TEXT,
      "simOperatorName" TEXT,
      "registrationNumber" TEXT,
      "createdBy" INTEGER REFERENCES "users"("id"),
      "updatedBy" INTEGER REFERENCES "users"("id"),
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await sequelize.query(`
    CREATE INDEX IF NOT EXISTS "idx_employee_extra_details_company" ON "employee_extra_details" ("companyId");
  `);

  console.log("Employee extra-details schema ensured (employee_extra_details table)");
};

// ============================================================
// Employee bank accounts — one-to-many per user (admin/manager/
// employee), at most one PRIMARY+ACTIVE account per user enforced by the
// partial unique index below. bankAccountNumberEncrypted holds the only
// reversible copy of the account number (AES-256-GCM via
// config/bankAccountCrypto.ts); bankAccountNumberLast4 is derived once at
// write time so masked list/detail responses never touch the encrypted
// value. See app/model/employeeBankAccount.ts and modules/employeeProfile.
// ============================================================
export const ensureEmployeeBankAccountsSchema = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "employee_bank_accounts" (
      "id" SERIAL PRIMARY KEY,
      "userId" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "companyId" INTEGER,
      "bankAccountHolder" TEXT NOT NULL,
      "bankName" TEXT NOT NULL,
      "bankAccountNumberEncrypted" TEXT NOT NULL,
      "bankAccountNumberLast4" VARCHAR(4) NOT NULL,
      "bankIfsc" VARCHAR(11) NOT NULL,
      "bankBranchName" TEXT,
      "bankAccountType" TEXT,
      "upiId" TEXT,
      "isPrimary" BOOLEAN NOT NULL DEFAULT false,
      "status" VARCHAR(20) NOT NULL DEFAULT 'active',
      "createdBy" INTEGER REFERENCES "users"("id"),
      "updatedBy" INTEGER REFERENCES "users"("id"),
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await sequelize.query(`
    CREATE INDEX IF NOT EXISTS "idx_employee_bank_accounts_user" ON "employee_bank_accounts" ("userId");
  `);
  await sequelize.query(`
    CREATE INDEX IF NOT EXISTS "idx_employee_bank_accounts_company" ON "employee_bank_accounts" ("companyId");
  `);
  await sequelize.query(`
    CREATE INDEX IF NOT EXISTS "idx_employee_bank_accounts_status" ON "employee_bank_accounts" ("status");
  `);

  // Enforces "at most one primary, active bank account per user" at the DB
  // level — this is what actually prevents two concurrent set-primary
  // requests from both succeeding; the service-layer transaction is
  // defense in depth on top of this, not the primary guarantee.
  await sequelize.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS "idx_employee_bank_accounts_one_primary_per_user"
      ON "employee_bank_accounts" ("userId")
      WHERE "isPrimary" = true AND "status" = 'active';
  `);

  console.log("Employee bank accounts schema ensured (employee_bank_accounts table + one-primary-per-user index)");
};

export const ensureTallyMastersSchema = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "tally_masters" (
      "id" SERIAL PRIMARY KEY,
      "user_id" INTEGER NOT NULL,
      "company_guid" VARCHAR(255) NOT NULL,
      "master_type" VARCHAR(100) NOT NULL,
      "tally_guid" VARCHAR(255) NOT NULL,
      "name" VARCHAR(255) NOT NULL,
      "parent" VARCHAR(255),
      "alter_id" INTEGER,
      "attributes" JSONB,
      "status" VARCHAR(50) DEFAULT 'active',
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT "idx_tally_masters_unique_user_company_type_guid" UNIQUE ("user_id", "company_guid", "master_type", "tally_guid")
    );
  `);

  console.log("Tally masters schema ensured (tally_masters table with UNIQUE (user_id, company_guid, master_type, tally_guid))");
};


// ============================================================
// Document Collection (brochures, price lists, catalogs, policies…) —
// modules/document. One row per uploaded file, scoped by companyId; the
// file itself lives in DigitalOcean Spaces (fileKey) and is streamed back
// through GET /documents/:id/download. Idempotent, runs on every boot —
// no migration file needed.
// ============================================================
export const ensureDocumentsSchema = async (sequelize: Sequelize): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "company_documents" (
      "id" SERIAL PRIMARY KEY,
      "companyId" INTEGER NOT NULL,
      "title" VARCHAR(200) NOT NULL,
      "description" TEXT,
      "category" VARCHAR(40) NOT NULL DEFAULT 'other',
      "fileUrl" TEXT NOT NULL,
      "fileKey" TEXT NOT NULL,
      "fileName" VARCHAR(255) NOT NULL,
      "mimeType" VARCHAR(150) NOT NULL,
      "fileSize" INTEGER NOT NULL,
      "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
      "uploadedBy" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await sequelize.query(`
    CREATE INDEX IF NOT EXISTS "company_documents_company_active_category_idx"
      ON "company_documents" ("companyId", "isActive", "category");
  `);
  await sequelize.query(`
    CREATE INDEX IF NOT EXISTS "company_documents_company_created_idx"
      ON "company_documents" ("companyId", "createdAt" DESC);
  `);

  console.log("Document collection schema ensured (company_documents)");
};
