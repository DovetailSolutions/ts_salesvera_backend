import crypto from "crypto";
import bcrypt from "bcrypt";
import { QueryTypes } from "sequelize";
import { sequelize, User } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { getCompanyScopedChildUserIds } from "../shared/userHierarchy";
import { sendNotification } from "../../config/notificationService";
import { NotificationType } from "../../app/model/Notification";
import { revokeAllSessionsForUser } from "../auth/refreshSession.service";
import { formatISTDisplay } from "../shared/istTime";

// ============================================================
// Password-reset OTPs — the e-mail OTP (users.otp) plus a code the
// company owner / an admin can generate when the e-mail doesn't arrive.
//
// Employee side is unchanged: the normal forgot-password screens
// (/api|/admin/verify-otp, /api|/admin/reset-password) accept either code.
//   • admin code: 6 digits, bcrypt-hashed, 10 minutes, single use,
//     5 wrong tries, a new one revokes the previous one.
//   • e-mail code: also limited to 5 wrong tries now (users."otpAttempts").
// After any successful reset every session of that user is signed out.
// ============================================================

export const OTP_TTL_MS = 10 * 60 * 1000;
export const MAX_ATTEMPTS = 5;
const MAX_CODES_PER_HOUR = 5;
const GENERATOR_ROLES = new Set(["admin", "user"]);
const TARGET_ROLES = new Set(["employee", "manager"]);

export const TOO_MANY_ATTEMPTS = "Too many wrong attempts. Please request a new OTP.";

interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

const fullName = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "";

// ── Admin / owner: generate ────────────────────────────────────────────────
export const generatePasswordOtp = async (caller: Caller, targetUserId: number) => {
  if (!GENERATOR_ROLES.has(caller.role)) {
    throw new ServiceError("Only the company owner or an admin can generate a password OTP", 403);
  }
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) throw new ServiceError("Valid userId is required");
  if (targetUserId === caller.userId) throw new ServiceError("You can't generate an OTP for yourself", 403);

  const target: any = await User.findByPk(targetUserId, {
    attributes: ["id", "firstName", "lastName", "email", "role", "status"],
  });
  if (!target) throw new ServiceError("User not found", 404);
  if (!TARGET_ROLES.has(target.role)) {
    throw new ServiceError("A password OTP can only be generated for an employee or a manager");
  }
  if (target.status === "delete") throw new ServiceError("This user has been deleted");
  if (target.status !== "active") throw new ServiceError("This user is deactivated — activate them first");

  const team = await getCompanyScopedChildUserIds(caller.userId, caller.companyId);
  if (!team.includes(targetUserId)) throw new ServiceError("This person is not on your team", 403);

  const [{ n }] = (await sequelize.query(
    `SELECT COUNT(*)::int AS n FROM "admin_password_otps" WHERE "userId" = :u AND "createdAt" > NOW() - INTERVAL '1 hour'`,
    { replacements: { u: targetUserId }, type: QueryTypes.SELECT }
  )) as any[];
  if (Number(n) >= MAX_CODES_PER_HOUR) {
    throw new ServiceError(`At most ${MAX_CODES_PER_HOUR} OTPs per hour for one person. Please try again later.`);
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  const otpHash = await bcrypt.hash(otp, 10);
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);

  await sequelize.transaction(async (transaction) => {
    // Only one live code per person.
    await sequelize.query(
      `UPDATE "admin_password_otps" SET "revokedAt" = NOW()
        WHERE "userId" = :u AND "usedAt" IS NULL AND "revokedAt" IS NULL`,
      { replacements: { u: targetUserId }, transaction }
    );
    await sequelize.query(
      `INSERT INTO "admin_password_otps" ("userId", "otpHash", "expiresAt", "createdBy", "companyId")
       VALUES (:u, :h, :e, :c, :co)`,
      { replacements: { u: targetUserId, h: otpHash, e: expiresAt, c: caller.userId, co: caller.companyId }, transaction }
    );
  });

  // Let the employee know a code was made for them (the code itself is
  // never sent here — the admin tells them).
  const creator: any = await User.findByPk(caller.userId, { attributes: ["firstName", "lastName", "email"] });
  sendNotification({
    receiverId: targetUserId,
    senderId: caller.userId,
    type: NotificationType.SYSTEM,
    title: "Password reset code",
    body: `${fullName(creator) || "Your admin"} generated a password reset code for you. It is valid for 10 minutes — ask them for it and use it on the Forgot password screen.`,
    data: { kind: "admin_password_otp" },
  }).catch((err) => console.error("passwordOtp: notify failed:", err));

  return {
    userId: target.id,
    name: fullName(target),
    email: target.email,
    otp,
    expiresAt,
    expiresAtIST: formatISTDisplay(expiresAt),
    validMinutes: OTP_TTL_MS / 60000,
  };
};

// ── Admin / owner: history ─────────────────────────────────────────────────
export const listPasswordOtps = async (caller: Caller, targetUserId: number) => {
  if (!GENERATOR_ROLES.has(caller.role)) throw new ServiceError("Not allowed", 403);
  const team = await getCompanyScopedChildUserIds(caller.userId, caller.companyId);
  if (!team.includes(targetUserId)) throw new ServiceError("This person is not on your team", 403);
  const rows = (await sequelize.query(
    `SELECT o."id", o."createdAt", o."expiresAt", o."usedAt", o."revokedAt", o."attempts",
            u."firstName", u."lastName", u."email"
       FROM "admin_password_otps" o
       LEFT JOIN "users" u ON u."id" = o."createdBy"
      WHERE o."userId" = :u
      ORDER BY o."createdAt" DESC
      LIMIT 10`,
    { replacements: { u: targetUserId }, type: QueryTypes.SELECT }
  )) as any[];
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id,
    generatedBy: fullName(r),
    createdAt: r.createdAt,
    createdAtIST: formatISTDisplay(r.createdAt),
    expiresAtIST: formatISTDisplay(r.expiresAt),
    status: r.usedAt
      ? "used"
      : r.revokedAt
        ? Number(r.attempts) >= MAX_ATTEMPTS ? "blocked" : "replaced"
        : new Date(r.expiresAt).getTime() < now ? "expired" : "active",
  }));
};

// ── Employee side: checking a code ─────────────────────────────────────────
/**
 * Does `otp` match this user's live admin code? A wrong code counts as an
 * attempt (5th wrong one revokes it). consume=true marks it used.
 */
export const matchAdminOtp = async (userId: number, otp: unknown, { consume = false } = {}): Promise<boolean> => {
  const code = String(otp ?? "").trim();
  const [row] = (await sequelize.query(
    `SELECT "id", "otpHash", "attempts" FROM "admin_password_otps"
      WHERE "userId" = :u AND "usedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > NOW()
      ORDER BY "createdAt" DESC LIMIT 1`,
    { replacements: { u: userId }, type: QueryTypes.SELECT }
  )) as any[];
  if (!row) return false;
  if (/^\d{6}$/.test(code) && (await bcrypt.compare(code, row.otpHash))) {
    if (consume) {
      await sequelize.query(`UPDATE "admin_password_otps" SET "usedAt" = NOW() WHERE "id" = :id`, { replacements: { id: row.id } });
    }
    return true;
  }
  await sequelize.query(
    `UPDATE "admin_password_otps"
        SET "attempts" = "attempts" + 1,
            "revokedAt" = CASE WHEN "attempts" + 1 >= :max THEN NOW() ELSE "revokedAt" END
      WHERE "id" = :id`,
    { replacements: { id: row.id, max: MAX_ATTEMPTS } }
  );
  return false;
};

/** Wrong tries against the e-mail OTP so far. */
export const emailOtpAttempts = async (userId: number): Promise<number> => {
  const [r] = (await sequelize.query(`SELECT "otpAttempts" FROM "users" WHERE "id" = :u`, {
    replacements: { u: userId },
    type: QueryTypes.SELECT,
  })) as any[];
  return Number(r?.otpAttempts ?? 0);
};

/** Count one wrong e-mail OTP try; the 5th one wipes the e-mail OTP. */
export const recordEmailOtpFailure = async (userId: number): Promise<void> => {
  await sequelize.query(
    `UPDATE "users"
        SET "otpAttempts" = "otpAttempts" + 1,
            "otp" = CASE WHEN "otpAttempts" + 1 >= :max THEN NULL ELSE "otp" END,
            "otpExpiry" = CASE WHEN "otpAttempts" + 1 >= :max THEN NULL ELSE "otpExpiry" END
      WHERE "id" = :u AND "otp" IS NOT NULL`,
    { replacements: { u: userId, max: MAX_ATTEMPTS } }
  );
};

/** A new e-mail OTP was sent — start counting wrong tries from zero. */
export const resetEmailOtpAttempts = async (userId: number): Promise<void> => {
  await sequelize.query(`UPDATE "users" SET "otpAttempts" = 0 WHERE "id" = :u`, { replacements: { u: userId } });
};

/** Password was reset: every code is spent and every session signed out. */
export const afterPasswordReset = async (userId: number): Promise<void> => {
  await sequelize.query(
    `UPDATE "admin_password_otps" SET "usedAt" = COALESCE("usedAt", NOW())
      WHERE "userId" = :u AND "usedAt" IS NULL AND "revokedAt" IS NULL`,
    { replacements: { u: userId } }
  );
  await resetEmailOtpAttempts(userId);
  // Access tokens issued before this moment stop working (tokenCheck).
  await sequelize
    // App-server clock (not the DB's NOW()) — the same clock that stamps the token's iat.
    .query(`UPDATE "users" SET "passwordChangedAt" = :t WHERE "id" = :u`, { replacements: { u: userId, t: new Date() } })
    .catch((err) => console.error("passwordOtp: passwordChangedAt not set:", err?.message));
  await revokeAllSessionsForUser(userId).catch((err) => console.error("passwordOtp: session revoke failed:", err));
};
