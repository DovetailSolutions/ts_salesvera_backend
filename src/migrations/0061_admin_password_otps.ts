import { Sequelize } from "sequelize";

/**
 * Admin-generated password-reset OTPs.
 *
 * When an employee / manager doesn't get the forgot-password e-mail, the
 * company owner or an admin generates a 6-digit code for them (Employee
 * Management → "Password reset OTP") and tells them. The employee types it
 * into the normal forgot-password OTP screen (web or app). The e-mail OTP
 * (users.otp) keeps working exactly as before — either code is accepted.
 *
 *   admin_password_otps  one row per generated code; only a bcrypt hash of
 *                        the code is stored. Valid 10 minutes, single use,
 *                        5 wrong tries max; a new code revokes the old one.
 *   users."otpAttempts"  wrong tries against the e-mail OTP (5 max, reset
 *                        when a new e-mail OTP is sent).
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "admin_password_otps" (
      "id" SERIAL PRIMARY KEY,
      "userId" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "otpHash" VARCHAR(255) NOT NULL,
      "purpose" VARCHAR(30) NOT NULL DEFAULT 'password_reset',
      "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL,
      "attempts" INTEGER NOT NULL DEFAULT 0,
      "usedAt" TIMESTAMP WITH TIME ZONE,
      "revokedAt" TIMESTAMP WITH TIME ZONE,
      "createdBy" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
      "companyId" INTEGER,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "admin_password_otps_user_idx" ON "admin_password_otps" ("userId", "createdAt" DESC);
    ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "otpAttempts" INTEGER NOT NULL DEFAULT 0;
  `);
}
