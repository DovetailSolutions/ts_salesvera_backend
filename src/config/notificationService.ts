import { Server } from "socket.io";
import { Notification, NotificationType } from "../app/model/Notification";
import { Device, User } from "../config/dbConnection";
import { sendPushNotification } from "./Notification";

// Only these three types are individually mutable (Settings module's "My
// Preferences" tab) — system/other notifications (security/account alerts)
// always go through regardless of preference.
const MUTABLE_TYPE_COLUMN: Partial<Record<NotificationType | string, "notifyChat" | "notifyTask" | "notifyMeeting">> = {
  [NotificationType.CHAT]: "notifyChat",
  [NotificationType.TASK]: "notifyTask",
  [NotificationType.MEETING]: "notifyMeeting",
};

// ─────────────────────────────────────────────────────────────────────────────
// 📡  Socket.io instance registry
// ─────────────────────────────────────────────────────────────────────────────
let _io: Server | null = null;

export const registerIo = (io: Server) => {
  _io = io;
};

// Sends a plain real-time event (no stored notification) to every open
// socket of one user — e.g. "modules_updated" so the app re-reads which
// modules (Leads) it should show. No-op before the socket server is up.
export const emitToUser = (userId: number, event: string, payload: Record<string, any>): void => {
  if (!_io) return;
  _io.to(`user_${userId}`).emit(event, payload);
};

// Signs a user out of every open web tab / app right away (account
// deactivated): tells their sockets why, then disconnects them. The socket
// handshake refuses inactive users, so they can't reconnect.
export const forceLogoutUser = (userId: number, reason: string, message: string): void => {
  if (!_io) return;
  const room = `user_${userId}`;
  _io.to(room).emit("force_logout", { reason, message });
  _io.in(room).disconnectSockets(true);
};

// ─────────────────────────────────────────────────────────────────────────────
// 🗂️  In-memory userId → Set<socketId> map (Supports multiple devices)
// ─────────────────────────────────────────────────────────────────────────────
const userSocketMap = new Map<number, Set<string>>();

export const setUserSocket = (userId: number, socketId: string) => {
  // 🔐 SAFETY: Remove this specific socketId from ANY other user (Prevention of socket reuse leaks)
  userSocketMap.forEach((sockets, uid) => {
    if (sockets.has(socketId)) {
      sockets.delete(socketId);
      if (sockets.size === 0) userSocketMap.delete(uid);
    }
  });

  if (!userSocketMap.has(userId)) {
    userSocketMap.set(userId, new Set());
  }
  userSocketMap.get(userId)!.add(socketId);
};

/** 
 * Removes a specific socket. 
 * Returns true if this was the LAST socket for the user (user is now fully offline).
 */
export const removeUserSocket = (userId: number, socketId: string): boolean => {
  const sockets = userSocketMap.get(userId);
  if (sockets) {
    sockets.delete(socketId);
    if (sockets.size === 0) {
      userSocketMap.delete(userId);
      return true; // Last socket gone
    }
  }
  return false;
};

export const isUserOnline = (userId: number): boolean => {
  return userSocketMap.has(userId) && userSocketMap.get(userId)!.size > 0;
};

// ─────────────────────────────────────────────────────────────────────────────
// 📤  Notification Logic
// ─────────────────────────────────────────────────────────────────────────────
export interface NotificationPayload {
  receiverId: number;
  senderId?: number | null;
  type?: NotificationType | string;
  title: string;
  body: string;
  data?: Record<string, any>;
  // Skip the per-receiver Firebase push — for callers that batch pushes
  // themselves and need the result (e.g. birthday.service.ts). Default false.
  skipPush?: boolean;
}

// Same as sendNotification, but resolves to the persisted notification row,
// or null if it was muted or failed to persist (used by birthday.service.ts).
export const sendNotificationWithResult = async (payload: NotificationPayload): Promise<Notification | null> => {
  const {
    senderId = null,
    type = NotificationType.SYSTEM,
    title,
    body,
    data = {},
  } = payload;
  const receiverId = Number(payload.receiverId);

  try {
    // 0️⃣ Respect the receiver's mute preference, if this type is mutable —
    // skipped entirely (not persisted, not delivered) rather than just
    // silencing real-time delivery, so a muted type doesn't quietly pile up
    // unread in their notification bell either.
    const prefColumn = MUTABLE_TYPE_COLUMN[type];
    if (prefColumn) {
      const receiver = await User.findByPk(receiverId, { attributes: [prefColumn] });
      if (receiver && (receiver as any)[prefColumn] === false) return null;
    }

    // 1️⃣ Persist to DB
    const notification = await Notification.create({
      receiverId,
      senderId,
      type,
      title,
      body,
      data,
      isRead: false,
    });

    const eventPayload = {
      id: notification.id,
      receiverId,
      senderId,
      type,
      title,
      body,
      data,
      isRead: false,
      createdAt: notification.createdAt,
    };

        // 2️⃣ Real-time delivery via socket.io
    // FIX: every connecting socket already joins `user_${userId}` (see
    // Notigication/chat.ts's connection handler, right next to the
    // setUserSocket() call that populates userSocketMap) — emitting to the
    // room already reaches every one of that user's sockets/tabs/devices.
    // Also emitting directly to each socket id from userSocketMap sent the
    // exact same event a second time to the exact same sockets, which was
    // the source of duplicate notifications (e.g. a regularization
    // create/approve/reject notification arriving twice) whenever a
    // receiver had an active connection. The room emit alone is sufficient.
    if (_io) {
      _io.to(`user_${receiverId}`).emit("notification", eventPayload);
    }

    // 3️⃣ Real-time delivery via Firebase
    if (!payload.skipPush) try {
      // No phone push to an account an admin deactivated.
      const receiverRow: any = await User.findByPk(receiverId, { attributes: ["status"] });
      if (receiverRow && receiverRow.status !== "active") return notification;
      const devices = await Device.findAll({
        where: { userId: receiverId, isActive: true }
      });

      if (devices.length > 0) {
        // Unique tokens: the same phone can have several device rows (reinstall,
        // new deviceId) and would otherwise get every push more than once.
        const tokens = [...new Set(devices.map(d => d.deviceToken).filter(t => !!t))];
        if (tokens.length > 0) {
          const firebaseData: Record<string, string> = {};
          Object.entries(data).forEach(([key, value]) => {
            firebaseData[key] = String(value);
          });
          firebaseData.notificationId = String(notification.id);
          firebaseData.type = type;
          // The app opens the right chat on tap from senderId (DM) / roomId
          // (group); without senderId the tap handler had nothing to open.
          if (senderId != null) firebaseData.senderId = String(senderId);

          await sendPushNotification({
            token: tokens,
            title,
            body,
            data: firebaseData,
          });
        }
      } 
    } catch (pushError) {
      console.error("⚠️ Push Notification failed:", pushError);
    }
    return notification;
  } catch (error) {
    console.error("❌ sendNotification error:", error);
    return null;
  }
};

export const sendNotification = async (payload: NotificationPayload): Promise<void> => {
  await sendNotificationWithResult(payload);
};
