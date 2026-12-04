import { User } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { getCompanyScopedChildUserIds } from "../shared/userHierarchy";
import { revokeAllSessionsForUser } from "../auth/refreshSession.service";
import { forceLogoutUser } from "../../config/notificationService";

// ============================================================
// Activate / deactivate a manager or employee (users.status).
//
// Deactivated ("deActive") users:
//   • can't log in — web /admin/login and app /api/login refuse them;
//   • lose every open session at once — refresh sessions revoked, open
//     sockets told "force_logout" and disconnected, and tokenCheck refuses
//     their old access tokens (401 ACCOUNT_DEACTIVATED);
//   • get no push notifications (sendNotification skips push to inactive
//     users; their devices are kept, so push resumes on reactivation).
// Nothing is deleted — reactivating restores access with all their data.
// ============================================================

export const USER_STATUSES = ["active", "deActive"] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

const TOGGLEABLE_ROLES = ["manager", "employee"];

export const DEACTIVATED_MESSAGE = "Your account has been deactivated. Please contact your admin.";

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

export const setUserStatus = async (caller: Caller, targetUserId: number, status: unknown) => {
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) throw new ServiceError("Valid userId is required");
  if (!USER_STATUSES.includes(status as UserStatus)) {
    throw new ServiceError(`status must be one of: ${USER_STATUSES.join(", ")}`);
  }
  if (targetUserId === caller.userId) throw new ServiceError("You can't change your own status", 403);

  const target: any = await User.findByPk(targetUserId, {
    attributes: ["id", "role", "status", "firstName", "lastName", "email"],
  });
  if (!target) throw new ServiceError("User not found", 404);
  if (!TOGGLEABLE_ROLES.includes(target.role)) {
    throw new ServiceError("Only managers and employees can be activated or deactivated", 400);
  }
  if (target.status === "delete") throw new ServiceError("This user has been deleted", 400);

  // Same team rule as the Attendance From / Branch List toggles.
  if (caller.role !== "super_admin") {
    const team = await getCompanyScopedChildUserIds(caller.userId, caller.companyId);
    if (!team.includes(targetUserId)) throw new ServiceError("This user is not on your team", 403);
  }

  const previousStatus = target.status;
  if (previousStatus !== status) {
    target.status = status;
    await target.save();
  }

  if (status === "deActive") {
    // Every step runs even when the user was already inactive, so a retry
    // finishes a sign-out that failed half way.
    await revokeAllSessionsForUser(targetUserId).catch((err) => console.error("userStatus: session revoke failed:", err));
    forceLogoutUser(targetUserId, "ACCOUNT_DEACTIVATED", DEACTIVATED_MESSAGE);
  }

  return {
    userId: target.id,
    name: [target.firstName, target.lastName].filter(Boolean).join(" ") || target.email,
    role: target.role,
    previousStatus,
    status: target.status as UserStatus,
  };
};
