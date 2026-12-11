import { Sequelize } from "sequelize";

/**
 * users."passwordChangedAt" — set when a password is reset through the
 * forgot-password flow (e-mail OTP or an admin-generated OTP). tokenCheck
 * refuses access tokens issued before it, so a reset signs the person out
 * of every device at once (access tokens otherwise live 30 days).
 */
export async function up(sequelize: Sequelize): Promise<void> {
  await sequelize.query(`
    ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "passwordChangedAt" TIMESTAMP WITH TIME ZONE;
  `);
}
