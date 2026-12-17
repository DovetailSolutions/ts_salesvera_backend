import { Op, QueryTypes } from "sequelize";
import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import {
  ChatRoom,
  ChatParticipant,
  Message,
  User,
  Permission,
  UserPermission,
  Company,
  sequelize,
} from "../config/dbConnection";
import { getUserPermissionsFromCache } from "../config/permissionCache";
import { v4 as uuid } from "uuid";
import {
  sendNotification,
  setUserSocket,
  removeUserSocket,
} from "../config/notificationService";
import {getAllSubordinateIds} from "../app/middlewear/comman"
import { uploadBufferToSpaces } from "../config/spaces";
import { collectUserCompanyIds, getCompanyScopedOrgWideUserIds, getCompanyScopedChildUserIdsFast } from "../modules/shared/userHierarchy";
import { resolveCompanyId } from "../config/tokenCheck";

// Group members must come from the caller's current company — the same
// audience the UserList contact picker shows (company-scoped there too).
// Only users positively belonging to other companies are refused;
// indeterminate membership stays allowed, as in UserList.
const membersOutsideCompany = async (memberIds: any[], companyId: any): Promise<number[]> => {
  if (!companyId) return [];
  const ids = memberIds.map(Number).filter((n) => Number.isFinite(n));
  const companiesByUser = await collectUserCompanyIds(ids);
  return ids.filter((id) => {
    const companies = companiesByUser.get(id);
    return !!companies && companies.size > 0 && !companies.has(Number(companyId));
  });
};

// ── Group chat helpers ─────────────────────────────────────────────────────

type ReactionRow = { emoji: string; userId: number; firstName: string | null; lastName: string | null };

/** Reactions for the given messages, keyed by message id. */
const loadReactions = async (messageIds: number[]): Promise<Map<number, ReactionRow[]>> => {
  const out = new Map<number, ReactionRow[]>();
  const ids = messageIds.map(Number).filter((n) => Number.isFinite(n));
  if (ids.length === 0) return out;
  const rows: any[] = await sequelize.query(
    `SELECT mr."messageId", mr."emoji", mr."userId", u."firstName", u."lastName"
       FROM "message_reactions" mr
       LEFT JOIN "users" u ON u.id = mr."userId"
      WHERE mr."messageId" IN (:ids)
      ORDER BY mr."createdAt"`,
    { replacements: { ids }, type: QueryTypes.SELECT },
  );
  for (const r of rows) {
    const list = out.get(Number(r.messageId)) ?? [];
    list.push({ emoji: r.emoji, userId: Number(r.userId), firstName: r.firstName, lastName: r.lastName });
    out.set(Number(r.messageId), list);
  }
  return out;
};

/** The caller's participant row in a group, or null if not a member. */
const groupMembership = async (roomPk: number, userId: number) =>
  ChatParticipant.findOne({ where: { chatRoomId: roomPk, userId } });

/**
 * Makes sure a group keeps at least one admin: if none is left, the
 * longest-standing member is promoted. Returns the promoted userId, if any.
 */
const ensureGroupHasAdmin = async (roomPk: number): Promise<number | null> => {
  const admin = await ChatParticipant.findOne({ where: { chatRoomId: roomPk, role: "admin" } });
  if (admin) return null;
  const oldest = await ChatParticipant.findOne({
    where: { chatRoomId: roomPk },
    order: [["createdAt", "ASC"], ["id", "ASC"]],
  });
  if (!oldest) return null;
  await oldest.update({ role: "admin" });
  return Number(oldest.userId);
};

const uploadToS3 = async (
  base64Data: string,
  fileName: string,
  mimeType: string
): Promise<string> => {
  // Strip data URL prefix if Flutter sends "data:image/jpeg;base64,..."
  const raw = base64Data.includes(",") ? base64Data.split(",")[1] : base64Data;
  const buffer = Buffer.from(raw, "base64");
  const ext = fileName.split(".").pop() || "bin";
  const key = `salesvera/chat/${uuid()}.${ext}`;

  return uploadBufferToSpaces(key, buffer, mimeType);
};

// FIX: loads a user's "module:action" permission strings from the DB.
//      Used by the socket permission check below (reuses the same cache as HTTP routes).
const loadUserPermissionsFromDB = async (
  userId: number
): Promise<string[]> => {
  const userPerms = await UserPermission.findAll({
    where: { userId },
    include: [{ model: Permission, as: "permission", attributes: ["module", "action"] }],
    attributes: [],
  });
  return userPerms.map((up: any) => `${up.permission.module}:${up.permission.action}`);
};

type UserWithRelations = any & {
  createdUsers?: UserWithRelations[];
};

async function getAllRelatedUserIds(
  userId: number,
  includeSelf = false
): Promise<number[]> {
  const result = new Set<number>();
  if (includeSelf) result.add(userId);

  // 1. Fetch recursively UP (parents) and DOWN (children)
  async function fetchRelations(
    id: number,
    direction: "children" | "parents"
  ): Promise<void> {
    const processedIds = new Set<number>();
    const queue: number[] = [id];

    while (queue.length > 0) {
      const currentId = queue.shift()!;

      if (processedIds.has(currentId)) continue;
      processedIds.add(currentId);

      const user = (await User.findByPk(currentId, {
        include: [
          {
            model: User,
            as: direction === "children" ? "createdUsers" : "creators",
            through: { attributes: [] },
            attributes: ["id"],
          },
        ],
      })) as UserWithRelations;

      const relations =
        direction === "children" ? user.createdUsers : user.creators;

      if (!relations) continue;

      for (const relation of relations) {
        if (!result.has(relation.id)) {
          result.add(relation.id);
          queue.push(relation.id);
        }
      }
    }
  }

  // 2. Fetch Horizontal Peers (Siblings - users created by the same parents)
  async function fetchPeers(id: number): Promise<void> {
    const user = (await User.findByPk(id, {
      include: [
        {
          model: User,
          as: "creators",
          through: { attributes: [] },
          include: [
            {
              model: User,
              as: "createdUsers",
              through: { attributes: [] },
              attributes: ["id"],
            },
          ],
        },
      ],
    })) as any;

    if (user?.creators) {
      for (const creator of user.creators) {
        if (creator.createdUsers) {
          for (const peer of creator.createdUsers) {
            result.add(peer.id);
          }
        }
      }
    }
  }

  // Execute all logic
  await Promise.all([
    fetchRelations(userId, "children"),
    fetchRelations(userId, "parents"),
    // fetchPeers(userId),
  ]);

  return Array.from(result);
}

// 🟢 employee UserList: own admin + own manager + all "cousins"
// (every other employee under the same admin, regardless of which manager created them)
async function getSalePersonChatUserIds(userId: number): Promise<number[]> {
  const result = new Set<number>();

  // 1. Walk UP: own manager (direct creator) + own admin (root admin/super_admin)
  let currentId = userId;
  let managerId: number | null = null;
  let adminId: number | null = null;
  let isFirst = true;

  while (true) {
    const currentUser = (await User.findByPk(currentId, {
      include: [
        {
          model: User,
          as: "creators",
          attributes: ["id", "role"],
          through: { attributes: [] },
        },
      ],
    })) as UserWithRelations;

    const creator = currentUser?.creators?.[0];

    if (isFirst) {
      managerId = creator?.id ?? null;
      isFirst = false;
    }

    if (!creator) break;

    if (creator.role === "admin" || creator.role === "super_admin") {
      adminId = creator.id;
      break;
    }

    currentId = creator.id;
  }

  if (managerId) result.add(managerId);
  if (adminId) result.add(adminId);

  // 2. Cousins: every employee whose creator is a manager under the same admin
  if (adminId) {
    const admin = (await User.findByPk(adminId, {
      include: [
        {
          model: User,
          as: "createdUsers",
          attributes: ["id", "role"],
          through: { attributes: [] },
        },
      ],
    })) as UserWithRelations;

    const managerIds = (admin?.createdUsers || [])
      .filter((u: any) => u.role === "manager")
      .map((u: any) => u.id);

    if (managerIds.length > 0) {
      const salePersons = await User.findAll({
        where: { role: "employee" },
        attributes: ["id"],
        include: [
          {
            model: User,
            as: "creators",
            attributes: [],
            through: { attributes: [] },
            where: { id: { [Op.in]: managerIds } },
          },
        ],
      });

      salePersons.forEach((sp: any) => result.add(sp.id));
    }
  }

  return Array.from(result);
}


// ── Pinned messages (WhatsApp-style) ──────────────────────────────────────
const PIN_LIMIT = 3;
const PIN_DURATIONS: Record<string, number> = { "24h": 24 * 3600e3, "7d": 7 * 86400e3, "30d": 30 * 86400e3 };

/** Active (not expired) pins of a chat, oldest first, with the pinned message. */
async function loadPins(chatRoomId: number) {
  const rows = (await sequelize.query(
    `SELECT p."messageId", p."pinnedBy", p."createdAt" AS "pinnedAt", p."expiresAt",
            TRIM(CONCAT(COALESCE(u."firstName", ''), ' ', COALESCE(u."lastName", ''))) AS "pinnedByName",
            m."message", m."mediaType", m."mediaUrl", m."fileName", m."senderId",
            TRIM(CONCAT(COALESCE(s."firstName", ''), ' ', COALESCE(s."lastName", ''))) AS "senderName"
       FROM "chat_pinned_messages" p
       JOIN "messages" m ON m."id" = p."messageId"
       LEFT JOIN "users" u ON u."id" = p."pinnedBy"
       LEFT JOIN "users" s ON s."id" = m."senderId"
      WHERE p."chatRoomId" = :room AND p."expiresAt" > NOW()
      ORDER BY p."createdAt" ASC`,
    { replacements: { room: chatRoomId }, type: QueryTypes.SELECT }
  )) as any[];
  return rows.map((r) => ({
    messageId: r.messageId,
    pinnedBy: { id: r.pinnedBy, name: r.pinnedByName || "Someone" },
    pinnedAt: r.pinnedAt,
    expiresAt: r.expiresAt,
    message: {
      id: r.messageId, message: r.message, mediaType: r.mediaType, mediaUrl: r.mediaUrl,
      fileName: r.fileName, senderId: r.senderId, senderName: r.senderName || null,
    },
  }));
}

// One emoji (incl. skin tones / ZWJ sequences / flags), nothing else.
const EMOJI_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3|[#*0-9])+$/u;

export const initChatSocket = (io: Server) => {
  // ---------- 🔐 AUTH + PERMISSION MIDDLEWARE ----------
  // FIX: connection is rejected if the user lacks chat:read permission.
  //      This blocks the entire chat namespace for users without it —
  //      admin without chat:read cannot connect, so their manager/employee
  //      hierarchy cannot receive chat access either.
  io.use(async (socket, next) => {
    const token = (socket.handshake.auth?.token || socket.handshake.headers.token) as string;

    // FIX: log token presence/length on every handshake so a client-side
    // "connects but never authenticates" report (e.g. employee reconnect
    // sending an empty/stale token) can be diagnosed from server logs alone.
    console.log(
      `SOCKET: Handshake from ${socket.id} — tokenLen: ${token ? token.length : 0}`
    );

    if (!token) return next(new Error("Authentication error"));
    try {
      const decoded: any = jwt.verify(token, process.env.JWT_SECRET!);

      // Same rejection createTokenCheck/optionalTokenCheck apply on the HTTP
      // side: CreateToken signs access and refresh with the one JWT_SECRET
      // and only this `type` claim separates them, so without this a 60-day
      // refresh token opened a fully authenticated socket. Tokens issued
      // before the claim existed have no `type` and are unaffected.
      if (decoded?.type === "refresh") {
        return next(new Error("Authentication error"));
      }

      socket.data.user = decoded;

      const { userId, role, companyId } = decoded;

      // A user an admin deactivated can't open a socket (same rule as
      // tokenCheck on the HTTP side).
      const statusRow: any = await User.findByPk(Number(userId), { attributes: ["status"] });
      if (!statusRow || statusRow.status !== "active") {
        return next(new Error(statusRow?.status === "deActive" ? "ACCOUNT_DEACTIVATED" : "Authentication error"));
      }

      console.log(
        `SOCKET: Authenticated ${socket.id} — userId: ${userId}, role: ${role}`
      );

      // These roles always have chat access — no permission check needed
      const rolesWithChatAccess = ["super_admin", "admin", "manager", "user"];
      if (rolesWithChatAccess.includes(role)) return next();

      if (!companyId) {
        return next(new Error("Forbidden — no company context in token"));
      }

      // All other roles must have chat:read permission explicitly assigned
      const perms = await getUserPermissionsFromCache(
        Number(userId),
        () => loadUserPermissionsFromDB(Number(userId))
      );

      if (!perms.has("chat:read")) {
        return next(new Error("You do not have permission for chat"));
      }

      next();
    } catch (err: any) {
      console.log(`SOCKET: Auth failed for ${socket.id} — ${err?.message ?? err}`);
      next(new Error("Authentication failed"));
    }
  });

  io.on("connection", async (socket) => {


    const userId = Number(socket.data.user.userId); // ✅ Cast to number
    const userRole = socket.data.user.role;


    console.log(`SOCKET: Connected successfully! socketId: ${socket.id}, userId: ${userId}, role: ${userRole}`);

        // 📡 Register this user's socket for targeted notifications
    setUserSocket(userId, socket.id);

    // Join personal user room so real-time messages & group invites are received
    socket.join(`user_${userId}`);

    // Auto-join rooms + mark online in the background. Awaiting these here
    // delayed every socket.on(...) registration below, so anything a client
    // emitted right after connecting (e.g. sendMessage) was silently dropped.
    (async () => {
      try {
        const participations = await ChatParticipant.findAll({
          where: { userId },
          include: [{ model: ChatRoom, attributes: ["roomId"] }],
        });
        participations.forEach((p: any) => {
          if (p.ChatRoom?.roomId) {
            socket.join(p.ChatRoom.roomId);
          }
        });
      } catch (joinErr) {
        console.error("Auto-join rooms error:", joinErr);
      }

      await User.update({ onlineSatus: "online" }, { where: { id: userId } });

      // 📡 Broadcast this user's online status to ALL connected clients
      io.emit("userStatusChange", { userId, onlineSatus: "online" });
    })().catch((err) => console.error("Socket connect bookkeeping error:", err));

    // --------------------------------------------------------
    // 🟦 JOIN ROOM
    // --------------------------------------------------------
    socket.on("joinRoom",
      async ({ roomId, type = "private", members = [] }) => {
        try {
          let room = await ChatRoom.findOne({ where: { roomId } });
          const isNewRoom = !room;

          // 🔥 Create room if not exists
          if (!room) {
            // A new group made here skipped the member checks createGroup
            // does, so anyone could pull another company's user into a chat.
            if (type === "group" && members.length > 0) {
              const outside = await membersOutsideCompany(members, socket.data.user?.companyId);
              if (outside.length > 0) {
                return socket.emit("errorMessage", { error: "Cannot add users from a different company." });
              }
            }

            const newRoomId = roomId || uuid();

            room = await ChatRoom.create({
              roomId: newRoomId,
              type,
            });


          }

          // Use DB primary key for relations (VERY IMPORTANT)
          const dbRoomId = room.id;

          // Add current user as participant
          const participant = await ChatParticipant.findOne({
            where: { chatRoomId: dbRoomId, userId },
          });

          // FIX: previously any caller could join ANY pre-existing room just
          // by knowing/guessing its roomId — silently becoming a participant
          // with zero authorization check, then reading its history via
          // mychats/receiveMessage indefinitely. Only auto-join a brand-new
          // room (created above), a room the caller is already a member of,
          // or — for private chats — a room whose id is the deterministic
          // `${min(a,b)}-${max(a,b)}` pair for the caller's own userId (see
          // buildRoomId in UserChat.jsx): that's the normal "other party
          // opens the chat first" case, not an authorization gap.
          if (!participant && !isNewRoom) {
            const pairIds = type === "private" ? String(roomId).split("-").map(Number) : [];
            const isOwnPrivatePair =
              type === "private" && pairIds.length === 2 && pairIds.every((n) => Number.isInteger(n)) && pairIds.includes(Number(userId));
            if (!isOwnPrivatePair) {
              return socket.emit("errorMessage", { error: "You are not a member of this room." });
            }
          }

          if (!participant) {
            await ChatParticipant.create({
              chatRoomId: dbRoomId,
              userId,
            });
          }

          // Group chat → add members (only meaningful when the room was just created)
          if (isNewRoom && type === "group" && members.length > 0) {
            const bulk = members.map((m: any) => ({
              chatRoomId: dbRoomId,
              userId: m,
            }));

            await ChatParticipant.bulkCreate(bulk, {
              ignoreDuplicates: true,
            });
          }

          socket.join(room.roomId);

          socket.emit("roomJoined", {
            roomId: room.roomId,
            type: room.type,
          });

        } catch (error) {
          console.error("Join room error:", error);
          socket.emit("errorMessage", { error: "Unable to join room" });
        }
      }
    );

    // --------------------------------------------------------
    // 🟦 SEND MESSAGE
    // --------------------------------------------------------
    socket.on("sendMessage", async ({ roomId, message, replyTo }) => {
      try {
        // FIX: sending a message requires chat:send permission in addition to the
        //      chat:read check already enforced at connection time.
        const { userId: tokenUserId, role: tokenRole, companyId: tokenCompanyId } = socket.data.user;
        const rolesWithChatAccess = ["super_admin", "admin", "manager", "user"];
        if (!rolesWithChatAccess.includes(tokenRole)) {
          const perms = await getUserPermissionsFromCache(
            Number(tokenUserId),
            () => loadUserPermissionsFromDB(Number(tokenUserId))
          );
          if (!perms.has("chat:send")) {
            return socket.emit("errorMessage", {
              error: "You do not have permission for chat",
            });
          }
        }

        const room = await ChatRoom.findOne({ where: { roomId } });

        if (!room)
          return socket.emit("errorMessage", { error: "Invalid roomId" });

        const isParticipant = await ChatParticipant.findOne({
          where: { chatRoomId: room.id, userId },
        });

        if (!isParticipant) {
          return socket.emit("errorMessage", {
            error: "You are not a room member",
          });
        }

        // A reply may only quote a message from this same chat.
        const quoted = replyTo
          ? await Message.findOne({
              where: { id: Number(replyTo) || 0, chatRoomId: room.id },
              attributes: ["id", "message", "mediaUrl", "mediaType", "fileName", "senderId"],
            })
          : null;

        const newMessage = await Message.create({
          chatRoomId: room.id,
          senderId: userId,
          message,
          replyTo: quoted ? quoted.id : null,
        });

        // Attach quoted message data so frontend can render WhatsApp-style reply preview
        const replyToMessage: any = quoted;

        // FIX: the raw Message row only carries `chatRoomId` (the numeric
        // DB FK), never the string `roomId` the frontend joined/tracks the
        // conversation by. formatMessage() on the client falls back to
        // "whatever room is currently open" whenever `roomId` is missing,
        // so a message for a chat the recipient doesn't have open right
        // now was silently misattributed (or dropped from the unread/
        // notification path) instead of showing up live. Attaching the
        // real roomId here removes the need for that fallback entirely.
        const sender = await User.findByPk(userId, {
          attributes: ["id", "firstName", "lastName", "email"],
        }) as any;

        const messagePayload = {
          ...newMessage.toJSON(),
          roomId,
          replyToMessage: replyToMessage ? replyToMessage.toJSON() : null,
          Sender: sender ? sender.toJSON() : { id: userId, firstName: "User" },
        };

        // Touch room updatedAt
        await (room as any).changed('updatedAt', true);
        await room.save().catch(() => {});

        const participants = await ChatParticipant.findAll({
          where: { chatRoomId: room.id },
        });

        // One emit to the room AND every participant's user room (covers
        // sockets that haven't joined roomId). Socket.IO delivers a multi-room
        // emit once per socket; the previous separate emits reached every
        // socket in both rooms twice, doubling chat unread counts.
        io.to(roomId).to(participants.map((p) => `user_${p.userId}`)).emit("receiveMessage", messagePayload);
        const senderName = sender
          ? `${sender.firstName ?? ""} ${sender.lastName ?? ""}`.trim()
          : "Someone";

        // FIX: group notifications previously read "New message from X" with
        // no mention of which group — indistinguishable from a private
        // message. Lead with the group name and prefix the body with the
        // sender's name so a group notification is self-explanatory.
        const isGroupChat = room.type === "group";
        const notifTitle = isGroupChat ? (room.groupName || "Group") : `New message from ${senderName}`;
        const notifBody = isGroupChat
          ? `${senderName}: ${message ?? "📎 Media message"}`
          : (message ?? "📎 Media message");

        // @mentions (the app inserts "@First Last"). A mention reaches the
        // member even if they muted the group, as on WhatsApp.
        const mentioned = new Set<number>();
        if (isGroupChat && typeof message === "string" && message.includes("@")) {
          const members = await User.findAll({
            where: { id: { [Op.in]: participants.map((p) => p.userId) } },
            attributes: ["id", "firstName", "lastName"],
          }) as any[];
          const lower = message.toLowerCase();
          for (const m of members) {
            const full = `${m.firstName ?? ""} ${m.lastName ?? ""}`.trim().toLowerCase();
            if (full && lower.includes(`@${full}`)) mentioned.add(Number(m.id));
          }
        }

        for (const participant of participants) {
          if (participant.userId === userId) continue; // skip sender
          const isMentioned = mentioned.has(Number(participant.userId));
          if (isGroupChat && (participant as any).isMuted && !isMentioned) continue;

          await sendNotification({
            receiverId: participant.userId,
            senderId: userId,
            type: "chat",
            title: isMentioned
              ? `${senderName} mentioned you in ${room.groupName || "a group"}`
              : notifTitle,
            body: isMentioned ? (message ?? notifBody) : notifBody,
            data: {
              roomId,
              messageId: String(newMessage.id),
            },
          });
        }

      } catch (error) {
        console.error("Send message error:", error);
        socket.emit("errorMessage", { error: "Failed to send message" });
      }
    });

    // --------------------------------------------------------
    // 🟦 SEND FILE MESSAGE (image · video · audio · document · any file)
    // --------------------------------------------------------
    // Payload:
    //   roomId   : string
    //   fileData : base64 encoded file content
    //   fileName : original file name e.g. "photo.jpg"
    //   mimeType : e.g. "image/jpeg", "video/mp4", "application/pdf"
    //   caption? : optional text with the file
    //   replyTo? : optional message id being replied to
    socket.on("sendFileMessage", async ({ roomId, fileData, fileName, mimeType, caption, replyTo }) => {
      try {
        if (!fileData || !fileName || !mimeType) {
          return socket.emit("errorMessage", {
            error: "fileData, fileName and mimeType are required",
          });
        }

        const { userId: tokenUserId, role: tokenRole } = socket.data.user;
        const rolesWithChatAccess = ["super_admin", "admin", "manager", "user"];
        if (!rolesWithChatAccess.includes(tokenRole)) {
          const perms = await getUserPermissionsFromCache(
            Number(tokenUserId),
            () => loadUserPermissionsFromDB(Number(tokenUserId))
          );
          if (!perms.has("chat:send")) {
            return socket.emit("errorMessage", {
              error: "You do not have permission for chat",
            });
          }
        }

        const room = await ChatRoom.findOne({ where: { roomId } });
        if (!room)
          return socket.emit("errorMessage", { error: "Invalid roomId" });

        const isParticipant = await ChatParticipant.findOne({
          where: { chatRoomId: room.id, userId },
        });
        if (!isParticipant) {
          return socket.emit("errorMessage", { error: "You are not a room member" });
        }

        // Upload file to S3 and get public URL
        const mediaUrl = await uploadToS3(fileData, fileName, mimeType);

        // Derive mediaType from mimeType
        let mediaType = "file";
        if (mimeType.startsWith("image/"))       mediaType = "image";
        else if (mimeType.startsWith("video/"))  mediaType = "video";
        else if (mimeType.startsWith("audio/"))  mediaType = "audio";
        else if (
          mimeType === "application/pdf" ||
          mimeType.includes("word") ||
          mimeType.includes("excel") ||
          mimeType.includes("spreadsheet") ||
          mimeType.includes("presentation") ||
          mimeType.includes("powerpoint") ||
          mimeType === "text/plain"
        ) {
          mediaType = "document";
        }

        // A reply may only quote a message from this same chat.
        const quoted = replyTo
          ? await Message.findOne({
              where: { id: Number(replyTo) || 0, chatRoomId: room.id },
              attributes: ["id", "message", "mediaUrl", "mediaType", "fileName", "senderId"],
            })
          : null;

        const newMessage = await Message.create({
          chatRoomId: room.id,
          senderId: userId,
          message: caption ?? null,
          mediaUrl,
          mediaType,
          fileName: fileName ?? null,
          replyTo: quoted ? quoted.id : null,
        });

        // Attach quoted message data so frontend can render WhatsApp-style reply preview
        const replyToMessage: any = quoted;

        const sender = await User.findByPk(userId, {
          attributes: ["id", "firstName", "lastName", "email"],
        }) as any;

        const filePayload = {
          ...newMessage.toJSON(),
          roomId,
          replyToMessage: replyToMessage ? replyToMessage.toJSON() : null,
          Sender: sender ? sender.toJSON() : { id: userId, firstName: "User" },
        };

        // Touch room updatedAt
        await (room as any).changed('updatedAt', true);
        await room.save().catch(() => {});

        const participants = await ChatParticipant.findAll({
          where: { chatRoomId: room.id },
        });

        // Single multi-room emit — same once-per-socket reason as sendMessage.
        io.to(roomId).to(participants.map((p) => `user_${p.userId}`)).emit("receiveFileMessage", filePayload);
        const senderName = sender
          ? `${sender.firstName ?? ""} ${sender.lastName ?? ""}`.trim()
          : "Someone";

        // Voice notes from the apps are named "voice-note-<time>-<ms>.<ext>".
        const isVoiceNote = /^voice-note-\d+-\d+\.[a-z0-9]+$/i.test(String(fileName ?? ""));
        const mediaLabel =
          isVoiceNote              ? "🎤 Voice message" :
          mediaType === "image"    ? "📷 Image" :
          mediaType === "video"    ? "🎥 Video" :
          mediaType === "audio"    ? "🎵 Audio" :
          mediaType === "document" ? "📄 Document" :
                                     "📎 File";

        // FIX: same group-identification fix as sendMessage — lead with the
        // group name and prefix the body with the sender's name.
        const isGroupChat = room.type === "group";
        const notifTitle = isGroupChat ? (room.groupName || "Group") : `New message from ${senderName}`;
        const notifBody = isGroupChat ? `${senderName}: ${mediaLabel}` : mediaLabel;

        for (const participant of participants) {
          if (participant.userId === userId) continue;
          if (isGroupChat && (participant as any).isMuted) continue; // muted group
          await sendNotification({
            receiverId: participant.userId,
            senderId: userId,
            type: "chat",
            title: notifTitle,
            body: notifBody,
            data: { roomId, messageId: String(newMessage.id) },
          });
        }
      } catch (error: any) {
        console.error("Send file message error:", error);
        socket.emit("errorMessage", {
          error: "Failed to send file message",
          detail: error?.message ?? String(error),
        });
      }
    });

    // --------------------------------------------------------
    // 🟦 FORWARD MESSAGE  (copy a message into another room)
    // --------------------------------------------------------
    // Payload: { messageId, toRoomId }
    // --------------------------------------------------------
    // 🟦 FORWARD A MESSAGE (WhatsApp-style)
    //    { messageId, toRoomIds: string[] (max 5) }   — toRoomId (one) still works
    //    A room id like "3-5" is a private chat with that person; it is created
    //    if the two have never chatted.
    // --------------------------------------------------------
    socket.on("forwardMessage", async ({ messageId, toRoomId, toRoomIds }) => {
      try {
        const targets: string[] = [
          ...new Set(
            (Array.isArray(toRoomIds) ? toRoomIds : toRoomId ? [toRoomId] : [])
              .map((r: any) => String(r ?? "").trim())
              .filter(Boolean)
          ),
        ];
        if (!targets.length) {
          return socket.emit("errorMessage", { error: "Choose at least one chat to forward to." });
        }
        if (targets.length > 5) {
          return socket.emit("errorMessage", { error: "You can forward to up to 5 chats at a time." });
        }

        const originalMsg = await Message.findByPk(messageId);
        if (!originalMsg) {
          return socket.emit("errorMessage", { error: "Original message not found" });
        }

        // FIX: previously only the target room's membership was checked —
        // the caller could forward any message by id (sequential integers,
        // easily enumerated) regardless of whether they belonged to the
        // room it originally came from, exfiltrating cross-tenant content.
        const isSourceParticipant = await ChatParticipant.findOne({
          where: { chatRoomId: (originalMsg as any).chatRoomId, userId },
        });
        if (!isSourceParticipant) {
          return socket.emit("errorMessage", { error: "You are not a member of the source room" });
        }

        const sender = (await User.findByPk(userId, {
          attributes: ["id", "firstName", "lastName", "email"],
        })) as any;
        const senderName = sender ? `${sender.firstName ?? ""} ${sender.lastName ?? ""}`.trim() || "Someone" : "Someone";

        const sent: string[] = [];
        const failed: { roomId: string; error: string }[] = [];

        for (const target of targets) {
          // Resolve / create the target room and check the caller may post there.
          let targetRoom = await ChatRoom.findOne({ where: { roomId: target } });
          const pair = target.split("-").map(Number);
          const isPrivatePair =
            pair.length === 2 && pair.every((n) => Number.isInteger(n) && n > 0) && pair.includes(Number(userId)) && pair[0] !== pair[1];

          if (!targetRoom || targetRoom.type !== "group") {
            if (!isPrivatePair) {
              failed.push({ roomId: target, error: "Chat not found" });
              continue;
            }
            const otherId = pair.find((n) => n !== Number(userId))!;
            const outside = await membersOutsideCompany([otherId], socket.data.user?.companyId);
            const other = await User.findByPk(otherId, { attributes: ["id", "status"] });
            if (outside.length || !other || (other as any).status === "delete") {
              failed.push({ roomId: target, error: "You can't message this person" });
              continue;
            }
            if (!targetRoom) targetRoom = await ChatRoom.create({ roomId: target, type: "private" });
            // Both people belong to a private chat, so the receiver gets it live
            // and in their chat list even if they never opened it.
            for (const uid of [Number(userId), otherId]) {
              const exists = await ChatParticipant.findOne({ where: { chatRoomId: targetRoom.id, userId: uid } });
              if (!exists) await ChatParticipant.create({ chatRoomId: targetRoom.id, userId: uid });
            }
          } else {
            const isParticipant = await ChatParticipant.findOne({
              where: { chatRoomId: targetRoom.id, userId },
            });
            if (!isParticipant) {
              failed.push({ roomId: target, error: "You are not a member of this group" });
              continue;
            }
          }

          const forwarded = await Message.create({
            chatRoomId: targetRoom.id,
            senderId: userId,
            message: originalMsg.message ?? null,
            mediaUrl: originalMsg.mediaUrl ?? null,
            mediaType: originalMsg.mediaType ?? null,
            fileName: originalMsg.fileName ?? null,
            replyTo: null,
            isForwarded: true,
          });

          await (targetRoom as any).changed("updatedAt", true);
          await targetRoom.save().catch(() => {});

          const participants = await ChatParticipant.findAll({ where: { chatRoomId: targetRoom.id } });
          const payload = {
            ...forwarded.toJSON(),
            roomId: target,
            forwarded: true,
            replyToMessage: null,
            reactions: [],
            Sender: sender ? sender.toJSON() : { id: userId, firstName: "User" },
          };
          io.to(target)
            .to(participants.map((p) => `user_${p.userId}`))
            .emit(forwarded.mediaUrl ? "receiveFileMessage" : "receiveMessage", payload);

          // Same notification as a normal message, marked as forwarded.
          const isGroupChat = targetRoom.type === "group";
          const preview = forwarded.message ?? "📎 Media message";
          for (const p of participants) {
            if (p.userId === userId) continue;
            await sendNotification({
              receiverId: p.userId,
              senderId: userId,
              type: "chat",
              title: isGroupChat ? targetRoom.groupName || "Group" : `New message from ${senderName}`,
              body: isGroupChat ? `${senderName}: ↪ ${preview}` : `↪ ${preview}`,
              data: { roomId: target, messageId: String(forwarded.id), event: "forwarded" },
            });
          }
          sent.push(target);
        }

        socket.emit("forwardMessage", { success: sent.length > 0, sent, failed });
      } catch (error) {
        console.error("Forward message error:", error);
        socket.emit("errorMessage", { error: "Failed to forward message" });
      }
    });

    // --------------------------------------------------------
    // 🟦 TYPING INDICATOR
    // --------------------------------------------------------
    socket.on("typing", (data) => {
      io.to(data.roomId).emit("typing", data);
    });

    // --------------------------------------------------------
    // 🟦 ONLINE / OFFLINE USER STATUS
    // --------------------------------------------------------
    socket.on("online", async (data) => {
      if (data.userId) {
        io.emit("onlineUser", { success: true, data: "online" });
      } else {
        io.emit("onlineUser", { success: true, data: "offline" });
      }
    });

    // --------------------------------------------------------
    // 🟦 SEEN MESSAGE
    // --------------------------------------------------------
    socket.on("seenMessage", async (msg) => {
      try {
        const message = await Message.findByPk(msg.msg_id);

        if (!message) return;

        await message.update({ status: "seen" });

        // Group rooms: status is shared by every member, so also record how
        // far THIS member has read. Never moves lastReadAt backwards.
        await sequelize.query(
          `UPDATE "chat_participants" cp
              SET "lastReadAt" = GREATEST(COALESCE(cp."lastReadAt", 'epoch'::timestamptz), :readAt)
             FROM "chat_rooms" r
            WHERE cp."chatRoomId" = :roomPk AND cp."userId" = :userId
              AND r.id = cp."chatRoomId" AND r."type" = 'group'`,
          {
            replacements: {
              readAt: (message as any).createdAt,
              roomPk: message.chatRoomId,
              userId,
            },
          },
        );

        io.to(msg.roomId).emit("seenMessage", {
          success: true,
          msg_id: msg.msg_id,
          seenBy: userId,
          roomId: msg.roomId,
          fileName: message.fileName,
          mediaUrl: message.mediaUrl,
          mediaType: message.mediaType,
        });
        if (message.senderId) {
          io.to(`user_${message.senderId}`).emit("seenMessage", {
            success: true,
            msg_id: msg.msg_id,
            seenBy: userId,
            roomId: msg.roomId,
          });
        }
      } catch (err) {
        console.error("Seen message error:", err);
      }
    });

    // --------------------------------------------------------
    // 🟦 DELETE MESSAGE
    // --------------------------------------------------------
    socket.on("messageToDelete", async (data) => {
      try {
        // FIX: senderId previously came from the client payload — any caller
        // could delete another user's message by supplying that user's id.
        // It must be the authenticated socket's own userId.
        const msg = await Message.findOne({
          where: { id: data.id, senderId: userId },
        });

        if (!msg) return;

        const { fileName, mediaUrl, mediaType, chatRoomId } = msg;
        // FIX: deletion was broadcast via io.emit — every connected socket,
        // including users with no access to this room, received the just
        // deleted message's fileName/mediaUrl. Scope it to the room instead.
        const room = await ChatRoom.findByPk(chatRoomId, { attributes: ["roomId"] });

        await msg.destroy();

        if (room) {
          // Room + every participant's user room, so members who haven't
          // opened this chat right now also drop the message.
          const participants = await ChatParticipant.findAll({
            where: { chatRoomId },
            attributes: ["userId"],
          });
          io.to(room.roomId).to(participants.map((p) => `user_${p.userId}`)).emit("Deleted", {
            id: msg.id,
            roomId: room.roomId,
            fileName,
            mediaUrl,
            mediaType,
          });
        }
      } catch (error) {
        console.error("Error deleting message:", error);
      }
    });

    // --------------------------------------------------------
    // 🟦 PIN / UNPIN A MESSAGE (any member, visible to everyone in the chat)
    //    pinMessage   { id, duration: "24h" | "7d" | "30d" }  (default 7d)
    //    unpinMessage { id }
    //    Both broadcast "pinnedUpdated" { roomId, pins }.
    // --------------------------------------------------------
    const pinTarget = async (rawId: any) => {
      const id = Number(rawId);
      if (!Number.isInteger(id) || id <= 0) return null;
      const msg = await Message.findByPk(id, { attributes: ["id", "chatRoomId"] });
      if (!msg) return null;
      const member = await ChatParticipant.findOne({ where: { chatRoomId: msg.chatRoomId, userId }, attributes: ["id"] });
      if (!member) {
        socket.emit("errorMessage", { error: "You are not a member of this chat." });
        return null;
      }
      return msg;
    };

    const broadcastPins = async (chatRoomId: number) => {
      const room = await ChatRoom.findByPk(chatRoomId, { attributes: ["roomId"] });
      if (!room) return;
      const participants = await ChatParticipant.findAll({ where: { chatRoomId }, attributes: ["userId"] });
      io.to(room.roomId)
        .to(participants.map((p) => `user_${p.userId}`))
        .emit("pinnedUpdated", { roomId: room.roomId, pins: await loadPins(chatRoomId) });
    };

    socket.on("pinMessage", async (data) => {
      try {
        const msg = await pinTarget(data?.id);
        if (!msg) return;
        const ms = PIN_DURATIONS[String(data?.duration || "7d")];
        if (!ms) return socket.emit("errorMessage", { error: "Choose 24 hours, 7 days or 30 days." });
        const expiresAt = new Date(Date.now() + ms);

        // Clear expired pins, then make room: a 4th pin replaces the oldest.
        await sequelize.query(
          `DELETE FROM "chat_pinned_messages" WHERE "chatRoomId" = :room AND "expiresAt" <= NOW()`,
          { replacements: { room: msg.chatRoomId } }
        );
        const [{ n }] = (await sequelize.query(
          `SELECT COUNT(*)::int AS n FROM "chat_pinned_messages" WHERE "chatRoomId" = :room AND "messageId" <> :id`,
          { replacements: { room: msg.chatRoomId, id: msg.id }, type: QueryTypes.SELECT }
        )) as { n: number }[];
        if (n >= PIN_LIMIT) {
          await sequelize.query(
            `DELETE FROM "chat_pinned_messages" WHERE "id" IN (
               SELECT "id" FROM "chat_pinned_messages"
                WHERE "chatRoomId" = :room AND "messageId" <> :id
                ORDER BY "createdAt" ASC LIMIT :extra)`,
            { replacements: { room: msg.chatRoomId, id: msg.id, extra: n - PIN_LIMIT + 1 } }
          );
        }

        // Re-pinning the same message refreshes its time and moves it to newest.
        await sequelize.query(
          `INSERT INTO "chat_pinned_messages" ("chatRoomId", "messageId", "pinnedBy", "expiresAt")
           VALUES (:room, :id, :uid, :exp)
           ON CONFLICT ("chatRoomId", "messageId")
           DO UPDATE SET "pinnedBy" = EXCLUDED."pinnedBy", "expiresAt" = EXCLUDED."expiresAt", "createdAt" = NOW()`,
          { replacements: { room: msg.chatRoomId, id: msg.id, uid: userId, exp: expiresAt } }
        );
        await broadcastPins(msg.chatRoomId);
      } catch (error) {
        console.error("Error pinning message:", error);
        socket.emit("errorMessage", { error: "Failed to pin message" });
      }
    });

    socket.on("unpinMessage", async (data) => {
      try {
        const msg = await pinTarget(data?.id);
        if (!msg) return;
        await sequelize.query(
          `DELETE FROM "chat_pinned_messages" WHERE "chatRoomId" = :room AND "messageId" = :id`,
          { replacements: { room: msg.chatRoomId, id: msg.id } }
        );
        await broadcastPins(msg.chatRoomId);
      } catch (error) {
        console.error("Error unpinning message:", error);
        socket.emit("errorMessage", { error: "Failed to unpin message" });
      }
    });

    // --------------------------------------------------------
    //  🟦 join user MESSAGE
    // -------------------------------------------------------

    socket.on("mychats", async (msg) => {
      try {
        const page = msg.page || 1;
        const limit = msg.limit || 10;
        const search = msg.search || "";
        const offset = (page - 1) * limit;
        let searchCondition = {};
        if (search !== "") {
          searchCondition = {
            [Op.or]: [
              { message: { [Op.iLike]: `%${search}%` } }, // message text
              { type: { [Op.iLike]: `%${search}%` } }, // optional field
              { senderName: { [Op.iLike]: `%${search}%` } }, // optional
            ],
          };
        }
        const chatRoom = await ChatRoom.findOne({
          where: { roomId: msg.roomId },
          attributes: ["id", "type"],
        });

        // FIX: previously any authenticated socket could read any room's
        // full message history just by knowing its roomId — no check that
        // the caller is actually a participant of that room.
        if (chatRoom) {
          const isParticipant = await ChatParticipant.findOne({
            where: { chatRoomId: chatRoom.id, userId },
            attributes: ["id"],
          });
          if (!isParticipant) {
            io.to(socket.id).emit("mychats", { success: false, error: "You are not a member of this room." });
            return;
          }
          // Opening a group (first page, no search) reads it up to now for
          // this member only. Messages already "seen" by someone else never
          // trigger seenMessage from this member, so this is what clears
          // their badge.
          if ((chatRoom as any).type === "group" && Number(page) === 1 && search === "") {
            await ChatParticipant.update(
              { lastReadAt: new Date() },
              { where: { chatRoomId: chatRoom.id, userId } },
            );
          }
        }

        const result = await Message.findAndCountAll({
          where: {
            chatRoomId: chatRoom?.id,
            ...searchCondition,
          },
          offset,
          limit,
          order: [["createdAt", "DESC"]],
          include: [
            {
              model: Message,
              as: "repliedMessage",
              required: false,
              attributes: ["id", "message", "mediaUrl", "mediaType", "fileName", "senderId"],
            },
          ],
        });

        const reactionsByMsg = await loadReactions(result.rows.map((m: any) => m.id));
        const pins = chatRoom ? await loadPins(chatRoom.id) : [];
        const messages = result.rows.map((msg: any) => {
          const plain = msg.get({ plain: true });
          const { repliedMessage, ...rest } = plain;
          return {
            ...rest,
            replyToMessage: repliedMessage ?? null,
            reactions: reactionsByMsg.get(Number(plain.id)) ?? [],
          };
        });

        io.to(socket.id).emit("mychats", {
          success: true,
          total: result.count,
          totalPages: Math.ceil(result.count / limit),
          currentPage: page,
          data: messages,
          pins,
        });
      } catch (error) {
        console.log("Error in mychats:", error);
      }
    });




    socket.on("UserList", async ({ page = 1, limit = 10, search = "" }) => {
      try {
        const offset = (page - 1) * limit;
        const cleanedSearch = typeof search === "string" ? search.trim() : "";

        // Admins, managers and employees chat with their WHOLE company (every
        // admin, manager and employee, plus the owner). Company comes from the
        // token, else is resolved the same way tokenCheck does.
        // PERF: the company list already contains everyone the old per-user
        // hierarchy walks (getAllRelatedUserIds / getSalePersonChatUserIds)
        // found inside the company, so those walks — one DB round trip per
        // person — are skipped for these roles; the company tree uses the
        // batched, level-by-level walker.
        const chatCompanyId = ["admin", "manager", "employee"].includes(userRole)
          ? socket.data.user?.companyId
            ? Number(socket.data.user.companyId)
            : await resolveCompanyId(Number(userId), userRole, null)
          : null;
        let childIds: number[];
        if (chatCompanyId != null) {
          const [orgWide, chatCompany] = await Promise.all([
            getCompanyScopedOrgWideUserIds(userId, chatCompanyId, getCompanyScopedChildUserIdsFast),
            (Company as any).findByPk(chatCompanyId, { attributes: ["userId"] }),
          ]);
          // The company owner ("user" role) sits above the admins, so add them too.
          const ownerIds = chatCompany?.userId ? [Number(chatCompany.userId)] : [];
          childIds = Array.from(new Set([...orgWide.map(Number), ...ownerIds]));
        } else {
          // Owner / super_admin / no company context — unchanged.
          childIds =
            userRole === "employee"
              ? await getSalePersonChatUserIds(userId)
              : await getAllRelatedUserIds(userId);
        }

        // FIX: both helpers above walk the creator hierarchy with no notion
        // of company — an admin/manager assigned to more than one company
        // saw the OTHER company's staff in their chat contact list too.
        // Filter using the same company-membership resolution
        // getCompanyScopedChildUserIds uses elsewhere, failing open (keep)
        // for anyone whose company membership is indeterminate rather than
        // risk hiding a legitimate contact.
        const socketCompanyId = socket.data.user?.companyId ? Number(socket.data.user.companyId) : null;
        let validUserIds = childIds;
        // The company list above (chatCompanyId set) is already company-scoped
        // by getCompanyScopedOrgWideUserIds — only the hierarchy-walk path
        // still needs this filter.
        if (chatCompanyId == null && socketCompanyId != null && childIds.length > 0) {
          const companyIdsByUser = await collectUserCompanyIds(childIds);
          validUserIds = childIds.filter((id) => {
            const companies = companyIdsByUser.get(id);
            if (!companies || companies.size === 0) return true;
            return companies.has(socketCompanyId);
          });
        }
        let userSearchCondition = {};
        if (cleanedSearch !== "") {
          userSearchCondition = {
            [Op.or]: [
              { firstName: { [Op.iLike]: `%${cleanedSearch}%` } },
              { lastName: { [Op.iLike]: `%${cleanedSearch}%` } },
              { email: { [Op.iLike]: `%${cleanedSearch}%` } },
            ],
          };
        }
        const result = await User.findAndCountAll({
          where: {
            id: {
              [Op.in]: validUserIds,
              [Op.ne]: userId, // ❌ exclude logged-in user
            },
            // Employees the owner deleted are not chat contacts any more.
            status: { [Op.ne]: "delete" },
            // The platform super admin is not part of any company's team —
            // never list them in a company user's chat contacts.
            ...(userRole !== "super_admin" ? { role: { [Op.ne]: "super_admin" } } : {}),
            ...userSearchCondition, // Add search conditions
          },
          attributes: [
            "id",
            "firstName",
            "lastName",
            "email",
            "role",
            "onlineSatus",
            "profile", // profile photo URL — shown as the chat avatar
          ],
          order: [["id", "DESC"]],
          limit,
          offset,
        });

        // FIX: unreadCount was always 0 — the include that was meant to
        // populate it was commented out entirely, so private-chat sidebar
        // badges never showed. Compute unreadCount + lastMessage/lastMessageAt
        // per candidate from the deterministic private-room id
        // (`${min(a,b)}-${max(a,b)}`, the same convention buildRoomId in
        // UserChat.jsx and joinRoom already rely on). Also sort by last
        // activity so the sidebar reflects the most recently active
        // conversation first (WhatsApp-style) instead of raw id order.
        // NOTE: this sort only reorders within the current page — a fully
        // global "most recent across all pages" ordering would need the
        // query to originate from ChatRoom/Message rather than User.
        // PERF: batched — 3 queries for the whole page (rooms, unread counts,
        // latest message per room) instead of 3 per contact.
        const plainRows = result.rows.map((rowUser: any) => rowUser.get({ plain: true }));
        const pairRoomIdOf = (otherId: number) =>
          userId < otherId ? `${userId}-${otherId}` : `${otherId}-${userId}`;
        const pairRoomIds = plainRows.map((u: any) => pairRoomIdOf(u.id));
        const rooms = pairRoomIds.length
          ? ((await ChatRoom.findAll({ where: { roomId: { [Op.in]: pairRoomIds } }, attributes: ["id", "roomId"] })) as any[])
          : [];
        const roomPkByRoomId = new Map<string, number>(rooms.map((r: any) => [String(r.roomId), Number(r.id)]));
        const roomPks = rooms.map((r: any) => Number(r.id));

        const unreadByRoom = new Map<number, number>();
        const latestByRoom = new Map<number, any>();
        if (roomPks.length) {
          const [unreadRows, latestRows] = await Promise.all([
            Message.findAll({
              attributes: ["chatRoomId", [sequelize.fn("COUNT", sequelize.col("id")), "cnt"]],
              where: { chatRoomId: { [Op.in]: roomPks }, status: "unseen", senderId: { [Op.ne]: userId } },
              group: ["chatRoomId"],
              raw: true,
            }) as Promise<any[]>,
            sequelize.query(
              `SELECT DISTINCT ON ("chatRoomId") "chatRoomId", "message", "mediaType", "fileName", "senderId", "createdAt"
                 FROM "messages" WHERE "chatRoomId" IN (:roomPks)
                 ORDER BY "chatRoomId", "createdAt" DESC`,
              { replacements: { roomPks }, type: QueryTypes.SELECT }
            ) as Promise<any[]>,
          ]);
          unreadRows.forEach((r: any) => unreadByRoom.set(Number(r.chatRoomId), Number(r.cnt)));
          latestRows.forEach((r: any) => latestByRoom.set(Number(r.chatRoomId), r));
        }

        const usersWithUnreadCounts = plainRows.map((userObj: any) => {
          const roomPk = roomPkByRoomId.get(pairRoomIdOf(userObj.id));
          const latest = roomPk != null ? latestByRoom.get(roomPk) : null;
          return {
            ...userObj,
            unreadCount: roomPk != null ? unreadByRoom.get(roomPk) ?? 0 : 0,
            lastMessage: latest ? latest.message ?? (latest.mediaType ? `📎 ${latest.mediaType}` : null) : null,
            lastMessageAt: latest ? latest.createdAt : null,
            lastMessageSenderId: latest ? latest.senderId : null,
            lastMessageMediaType: latest ? latest.mediaType : null,
            lastMessageFileName: latest ? latest.fileName : null,
          };
        });

        usersWithUnreadCounts.sort((a: any, b: any) => {
          const at = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
          const bt = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
          return bt - at;
        });

        io.to(socket.id).emit("UserList", {
          success: true,
          total: result.count,
          totalPages: Math.ceil(result.count / limit),
          currentPage: page,
          data: usersWithUnreadCounts,
        });
      } catch (error) {
        socket.emit("UserList", {
          success: false,
          error: "Unable to fetch user list",
        });
      }
    });


    // --------------------------------------------------------
    // 🟦 CREATE GROUP
    // --------------------------------------------------------
    socket.on("createGroup", async ({ members = [], name = "New Group" }) => {
      try {

        if (!members || members.length === 0) {
          return socket.emit("createGroup", { error: "Group members are required" });
        }

        const requester = await User.findByPk(userId, { attributes: ["tenantId"] }) as any;
        if (requester?.tenantId) {
          const validMembers = await User.findAll({
            where: { id: { [Op.in]: members }, tenantId: requester.tenantId },
            attributes: ["id"],
          }) as any[];
          if (validMembers.length !== members.length) {
            return socket.emit("createGroup", { error: "Cannot add users from a different tenant." });
          }
        }
        // One owner's tenant spans several companies — also keep members to
        // the caller's current company, matching the UserList contact picker.
        if ((await membersOutsideCompany(members, socket.data.user?.companyId)).length > 0) {
          return socket.emit("createGroup", { error: "Cannot add users from a different company." });
        }

        const newRoomId = uuid();

        const room = await ChatRoom.create({
          roomId: newRoomId,
          type: "group",
          groupName: name,
          createdBy: userId,
        });

        const dbRoomId = room.id;

        await ChatParticipant.create({
          chatRoomId: dbRoomId,
          userId,
          role: "admin", // the creator administers the group
        });

        const bulk = members.map((m: any) => ({
          chatRoomId: dbRoomId,
          userId: m,
        }));

        await ChatParticipant.bulkCreate(bulk, {
          ignoreDuplicates: true,
        });

        socket.join(room.roomId);

        const allMembers = [userId, ...members];
        allMembers.forEach((mId) => {
          io.to(`user_${mId}`).emit("groupCreated", {
            roomId: room.roomId,
            type: "group",
            groupName: room.groupName,
            createdBy: room.createdBy,
            members: allMembers,
          });
          io.in(`user_${mId}`).socketsJoin(room.roomId);
        });

        socket.emit("createGroup", {
          roomId: room.roomId,
          type: "group",
          groupName: room.groupName,
          createdBy: room.createdBy,
          members: allMembers,
        });

      } catch (error) {
        console.error("Create group error:", error);
        socket.emit("errorMessage", { error: "Unable to create group chat" });
      }
    });

    // --------------------------------------------------------
    // ADD MEMBERS TO GROUP
    // --------------------------------------------------------
    socket.on("addGroupMembers", async ({ roomId, newMembers = [] }) => {
      try {
        if (!newMembers || newMembers.length === 0) {
          return socket.emit("addGroupMembers", { error: "No members provided to add." });
        }

        const room = await ChatRoom.findOne({ where: { roomId, type: "group" } });
        if (!room) {
          return socket.emit("addGroupMembers", { error: "Group room not found." });
        }

        // Verify if the requester is part of the group
        const isParticipant = await ChatParticipant.findOne({
          where: { chatRoomId: room.id, userId },
        });

        if (!isParticipant) {
          return socket.emit("addGroupMembers", { error: "You are not a member of this group." });
        }

        // Tenant isolation: only allow adding users from the same tenant
        const requester = await User.findByPk(userId, { attributes: ["tenantId"] }) as any;
        if (requester?.tenantId) {
          const validMembers = await User.findAll({
            where: { id: { [Op.in]: newMembers }, tenantId: requester.tenantId },
            attributes: ["id"],
          }) as any[];
          if (validMembers.length !== newMembers.length) {
            return socket.emit("addGroupMembers", { error: "Cannot add users from a different tenant." });
          }
        }
        if ((await membersOutsideCompany(newMembers, socket.data.user?.companyId)).length > 0) {
          return socket.emit("addGroupMembers", { error: "Cannot add users from a different company." });
        }

        // Add the new members
        const bulk = newMembers.map((m: any) => ({
          chatRoomId: room.id,
          userId: m,
        }));

        await ChatParticipant.bulkCreate(bulk, {
          ignoreDuplicates: true,
        });

        io.to(roomId).emit("addGroupMembers", {
          roomId,
          newMembers,
          addedBy: userId
        });

        newMembers.forEach((mId: any) => {
          io.to(`user_${mId}`).emit("groupAdded", {
            roomId,
            groupName: room.groupName,
            addedBy: userId,
          });
          io.in(`user_${mId}`).socketsJoin(room.roomId);
        });

      } catch (error) {
        socket.emit("addGroupMembers", { error: "Unable to add members to group." });
      }
    });

    // --------------------------------------------------------
    // 🟦 REMOVE MEMBER FROM GROUP
    // --------------------------------------------------------
    socket.on("removeGroupMember", async ({ roomId, memberIdToRemove }) => {
      try {
        if (!memberIdToRemove) {
          return socket.emit("leaveGroup", { error: "Member ID to remove is required." });
        }

        const room = await ChatRoom.findOne({ where: { roomId, type: "group" } });
        if (!room) {
          return socket.emit("leaveGroup", { error: "Group room not found." });
        }

        // Verify if the requester is part of the group
        const isParticipant = await ChatParticipant.findOne({
          where: { chatRoomId: room.id, userId },
        });

        if (!isParticipant) {
          return socket.emit("leaveGroup", { error: "You are not a member of this group." });
        }

        // FIX: any member could remove anyone. Only group admins can, and
        // nobody can remove the group's creator.
        if ((isParticipant as any).role !== "admin") {
          return socket.emit("leaveGroup", { error: "Only group admins can remove members." });
        }
        if (Number(memberIdToRemove) === userId) {
          return socket.emit("leaveGroup", { error: "Use Exit group to leave the group." });
        }
        if (room.createdBy != null && Number(room.createdBy) === Number(memberIdToRemove)) {
          return socket.emit("leaveGroup", { error: "The group creator can't be removed." });
        }

        // Remove the member
        const removed = await ChatParticipant.destroy({
          where: { chatRoomId: room.id, userId: memberIdToRemove }
        });

        if (removed) {
          // Emit before kicking so the removed member's sockets get it too.
          io.to(roomId).to(`user_${memberIdToRemove}`).emit("leaveGroup", {
            roomId,
            removedMember: memberIdToRemove,
            removedBy: userId
          });
          io.in(`user_${memberIdToRemove}`).socketsLeave(roomId);
        } else {
          socket.emit("leaveGroup", { error: "Member not found in group." });
        }
      } catch (error) {
        socket.emit("leaveGroup", { error: "Unable to remove member from group." });
      }
    });

    // --------------------------------------------------------
    // 🟦 LEAVE GROUP
    // --------------------------------------------------------
    socket.on("leaveGroup", async ({ roomId }) => {
      try {
        const room = await ChatRoom.findOne({ where: { roomId, type: "group" } });
        if (!room) {
          return socket.emit("leaveGroup", { error: "Group room not found." });
        }

        // Remove the user from the participants table
        const removed = await ChatParticipant.destroy({
          where: { chatRoomId: room.id, userId }
        });

        if (removed) {
          // Leave the socket io room
          socket.leave(roomId);

          // Notify others in the room
          io.to(roomId).emit("memberLeft", {
            roomId,
            leftMember: userId
          });

          // The last admin left: hand the group to its longest-standing member.
          const promoted = await ensureGroupHasAdmin(room.id);
          if (promoted != null) {
            io.to(roomId).emit("groupAdminChanged", { roomId, memberId: promoted, isAdmin: true, changedBy: null });
          }

          socket.emit("leaveGroup", { roomId });

        } else {
          socket.emit("leaveGroup", { error: "You are not a member of this group." });
        }
      } catch (error) {
        socket.emit("leaveGroup", { error: "Unable to leave group." });
      }
    });

    // --------------------------------------------------------
    // 🟦 GET GROUP DETAILS
    // --------------------------------------------------------
    socket.on("getGroupDetails", async ({ roomId }) => {
      try {
        const room = await ChatRoom.findOne({ where: { roomId, type: "group" } });
        if (!room) {
          return socket.emit("getGroupDetails", { error: "Group room not found." });
        }

        // Verify participant access
        const isParticipant = await ChatParticipant.findOne({
          where: { chatRoomId: room.id, userId },
        });

        if (!isParticipant) {
          return socket.emit("getGroupDetails", { error: "You are not a member of this group." });
        }

        // Fetch all participants with their User details
        const participants = await ChatParticipant.findAll({
          where: { chatRoomId: room.id },
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "firstName", "lastName", "email", "role", "onlineSatus", "profile"] // profile = photo URL for the member avatar
            }
          ]
        });

        socket.emit("getGroupDetails", {
          roomId,
          groupName: room.groupName,
          createdBy: room.createdBy,
          createdAt: (room as any).createdAt,
          myRole: (isParticipant as any).role ?? "member",
          isPinned: !!(isParticipant as any).isPinned,
          isMuted: !!(isParticipant as any).isMuted,
          participants: participants
            .filter((p: any) => p.user)
            .map((p: any) => ({
              ...(p.user.toJSON ? p.user.toJSON() : p.user),
              groupRole: p.role ?? "member",
              joinedAt: p.createdAt,
            })),
        });

      } catch (error) {
        socket.emit("getGroupDetails", { error: "Unable to get group details." });
      }
    });

    // --------------------------------------------------------
    // 🟦 GET MY GROUPS
    // --------------------------------------------------------
    socket.on("getMyGroups", async ({ page = 1, limit = 10, search = "" }: any = {}) => {
      try {
        const offset = (page - 1) * limit;

        // 1. Find all ChatRoom IDs that the user is a participant of
        const userParticipations = await ChatParticipant.findAll({
          where: { userId },
          attributes: ['chatRoomId', 'lastReadAt', 'createdAt', 'isPinned', 'isMuted', 'role']
        });
        const myParticipation = new Map<number, any>(
          userParticipations.map((p: any) => [p.chatRoomId, p]),
        );
        const chatRoomIds = userParticipations.map(p => p.chatRoomId);
        // Per-member read point: lastReadAt, or when they joined if they have
        // never opened the group.
        const readSince = new Map<number, Date>(
          userParticipations.map((p: any) => [
            p.chatRoomId,
            p.lastReadAt ?? p.createdAt ?? new Date(0),
          ]),
        );
        if (chatRoomIds.length === 0) {
          return socket.emit("getMyGroups", {
            success: true,
            total: 0,
            totalPages: 0,
            currentPage: page,
            data: [],
          });
        }

        // 2. Fetch those ChatRoom details, filtering by type="group"
        const result = await ChatRoom.findAndCountAll({
          where: {
            id: { [Op.in]: chatRoomIds },
            type: "group",
            ...(search && { groupName: { [Op.iLike]: `%${search}%` } }), // ← Search by group name
          },
          offset,
          limit,
          order: [["updatedAt", "DESC"]], // Show newest/most recently active groups first
        });

        // 3. Attach unread message counts + last-message preview for each group
        const groupsWithUnreadCounts = await Promise.all(
          result.rows.map(async (group: any) => {
            const [unreadCount, latest] = await Promise.all([
              // Per member: messages from others since this member last read
              // the group. messages.status can't be used — it's shared by all
              // members, so one reader cleared everyone's badge.
              Message.count({
                where: {
                  chatRoomId: group.id,
                  senderId: { [Op.ne]: userId }, // Don't count my own messages
                  createdAt: { [Op.gt]: readSince.get(group.id) ?? new Date(0) },
                }
              }),
              Message.findOne({
                where: { chatRoomId: group.id },
                order: [["createdAt", "DESC"]],
                attributes: ["message", "mediaType", "fileName", "createdAt", "senderId"],
                include: [{ model: User, attributes: ["firstName", "lastName"] }],
              }),
            ]);

            const lastMessageSenderName = (latest as any)?.User
              ? `${(latest as any).User.firstName ?? ""} ${(latest as any).User.lastName ?? ""}`.trim()
              : null;

            // Convert Sequelize instance to POJO and inject unreadCount + last message
            return {
              ...group.get({ plain: true }),
              unreadCount,
              lastMessage: latest ? (latest.message ?? (latest.mediaType ? `📎 ${latest.mediaType}` : null)) : null,
              lastMessageAt: latest ? (latest as any).createdAt : null,
              lastMessageSenderId: latest ? latest.senderId : null,
              lastMessageSenderName,
              lastMessageMediaType: latest ? latest.mediaType : null,
              lastMessageFileName: latest ? latest.fileName : null,
              isPinned: !!myParticipation.get(group.id)?.isPinned,
              isMuted: !!myParticipation.get(group.id)?.isMuted,
              myRole: myParticipation.get(group.id)?.role ?? "member",
            };
          })
        );

        // FIX: previously ordered purely by ChatRoom.updatedAt at the DB
        // query level — but creating a Message never touches its parent
        // ChatRoom row, so that column stays frozen at creation time and
        // groups never actually moved to the top on new activity. Re-sort
        // by real last-message time (falling back to updatedAt for groups
        // with no messages yet).
        groupsWithUnreadCounts.sort((a: any, b: any) => {
          // Pinned groups first, then most recent activity.
          if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
          const at = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : new Date(a.updatedAt).getTime();
          const bt = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : new Date(b.updatedAt).getTime();
          return bt - at;
        });

        socket.emit("getMyGroups", {
          success: true,
          total: result.count,
          totalPages: Math.ceil(result.count / limit),
          currentPage: page,
          data: groupsWithUnreadCounts,
        });

      } catch (error) {
        console.error("Get my groups error:", error);
        socket.emit("getMyGroups", { error: "Unable to fetch group list." });
      }
    });

    // --------------------------------------------------------
    // 🟦 REACT TO A MESSAGE
    // --------------------------------------------------------
    // Payload: { messageId, emoji }. One reaction per member per message:
    // the same emoji again removes it, a different one replaces it.
    // Everyone in the room gets "messageReaction" with the full list.
    socket.on("reactMessage", async ({ messageId, emoji }) => {
      try {
        const msg = await Message.findByPk(messageId, {
          attributes: ["id", "chatRoomId", "senderId", "message", "mediaType", "fileName"],
        });
        if (!msg) return socket.emit("errorMessage", { error: "Message not found." });
        const member = await groupMembership(msg.chatRoomId, userId);
        if (!member) return socket.emit("errorMessage", { error: "You are not a member of this chat." });

        const clean = typeof emoji === "string" ? emoji.trim().slice(0, 32) : "";
        // Only a real emoji (skin tones, flags and ZWJ sequences included).
        if (clean && !EMOJI_RE.test(clean)) {
          return socket.emit("errorMessage", { error: "Please choose an emoji." });
        }
        const [existing]: any[] = await sequelize.query(
          `SELECT "emoji" FROM "message_reactions" WHERE "messageId" = :mid AND "userId" = :uid`,
          { replacements: { mid: msg.id, uid: userId }, type: QueryTypes.SELECT },
        );

        const removing = !clean || existing?.emoji === clean;
        if (removing) {
          await sequelize.query(
            `DELETE FROM "message_reactions" WHERE "messageId" = :mid AND "userId" = :uid`,
            { replacements: { mid: msg.id, uid: userId } },
          );
        } else {
          await sequelize.query(
            `INSERT INTO "message_reactions" ("messageId", "userId", "emoji", "createdAt", "updatedAt")
             VALUES (:mid, :uid, :emoji, NOW(), NOW())
             ON CONFLICT ("messageId", "userId")
             DO UPDATE SET "emoji" = EXCLUDED."emoji", "updatedAt" = NOW()`,
            { replacements: { mid: msg.id, uid: userId, emoji: clean } },
          );
        }

        const room = await ChatRoom.findByPk(msg.chatRoomId, { attributes: ["roomId", "type", "groupName"] });
        const participants = await ChatParticipant.findAll({
          where: { chatRoomId: msg.chatRoomId },
          attributes: ["userId"],
        });
        const reactions = (await loadReactions([msg.id])).get(Number(msg.id)) ?? [];
        let target = io.to(participants.map((p) => `user_${p.userId}`));
        if (room?.roomId) target = target.to(room.roomId);
        target.emit("messageReaction", {
          messageId: msg.id,
          roomId: room?.roomId ?? null,
          reactions,
          reactedBy: userId,
        });

        // Tell the message's sender (like WhatsApp) when someone else adds
        // or changes a reaction. Removing one never notifies.
        if (!removing && room && Number(msg.senderId) !== Number(userId)) {
          const reactor = (await User.findByPk(userId, { attributes: ["firstName", "lastName"] })) as any;
          const reactorName = reactor
            ? `${reactor.firstName ?? ""} ${reactor.lastName ?? ""}`.trim() || "Someone"
            : "Someone";
          // Drop paired *bold* / _italic_ / ~strike~ / `code` markers only, so a
          // lone "_" in a link or snake_case name stays.
          const raw = (msg.message ?? "").replace(/([*_~`])([^*_~`\n]+)\1/g, "$2").replace(/\s+/g, " ").trim();
          const snippet = raw
            ? `"${raw.length > 60 ? raw.slice(0, 60) + "…" : raw}"`
            : msg.mediaType?.startsWith("image") ? "your photo"
            : msg.mediaType?.startsWith("video") ? "your video"
            : msg.mediaType?.startsWith("audio") ? "your audio"
            : msg.fileName ? "your file" : "your message";
          const isGroupChat = (room as any).type === "group";
          await sendNotification({
            receiverId: msg.senderId,
            senderId: userId,
            type: "chat",
            title: isGroupChat ? ((room as any).groupName || "Group") : `${reactorName} reacted ${clean}`,
            body: isGroupChat ? `${reactorName} reacted ${clean} to ${snippet}` : `Reacted ${clean} to ${snippet}`,
            data: { event: "reaction", roomId: room.roomId, messageId: String(msg.id), emoji: clean, reactorId: String(userId) },
          });
        }
      } catch (error) {
        console.error("React message error:", error);
        socket.emit("errorMessage", { error: "Unable to react to message." });
      }
    });

    // --------------------------------------------------------
    // 🟦 EDIT MESSAGE
    // --------------------------------------------------------
    // Payload: { messageId, message }. Only the sender, only within
    // EDIT_WINDOW_MS of sending (WhatsApp rule), and the text can't be
    // emptied (a caption can be, the file stays). Everyone in the room
    // gets "messageEdited".
    socket.on("editMessage", async ({ messageId, message }) => {
      try {
        const EDIT_WINDOW_MS = 15 * 60 * 1000;
        const msg = await Message.findByPk(messageId);
        if (!msg || Number(msg.senderId) !== userId) {
          return socket.emit("errorMessage", { error: "You can only edit your own messages." });
        }
        if (Date.now() - new Date((msg as any).createdAt).getTime() > EDIT_WINDOW_MS) {
          return socket.emit("errorMessage", { error: "Messages can only be edited within 15 minutes of sending." });
        }
        const text = typeof message === "string" ? message.trim() : "";
        if (!text && !msg.mediaUrl) {
          return socket.emit("errorMessage", { error: "Message can't be empty." });
        }
        if (text.length > 10000) {
          return socket.emit("errorMessage", { error: "Message is too long." });
        }
        if ((msg.message ?? "") === text) return; // nothing changed

        const editedAt = new Date();
        await msg.update({ message: text || null, editedAt });

        const room = await ChatRoom.findByPk(msg.chatRoomId, { attributes: ["roomId"] });
        const participants = await ChatParticipant.findAll({
          where: { chatRoomId: msg.chatRoomId },
          attributes: ["userId"],
        });
        let target = io.to(participants.map((p) => `user_${p.userId}`));
        if (room?.roomId) target = target.to(room.roomId);
        target.emit("messageEdited", {
          messageId: msg.id,
          roomId: room?.roomId ?? null,
          message: text || null,
          editedAt,
        });
      } catch (error) {
        console.error("Edit message error:", error);
        socket.emit("errorMessage", { error: "Unable to edit message." });
      }
    });

    // --------------------------------------------------------
    // 🟦 MESSAGE INFO (who has read a group message)
    // --------------------------------------------------------
    // Payload: { messageId }. Only the sender can ask. "Read" means the
    // member's lastReadAt is at or after the message.
    socket.on("getMessageInfo", async ({ messageId }) => {
      try {
        const msg = await Message.findByPk(messageId);
        if (!msg || Number(msg.senderId) !== userId) {
          return socket.emit("getMessageInfo", { messageId, error: "Message info is only available for your own messages." });
        }
        const rows: any[] = await sequelize.query(
          `SELECT u.id, u."firstName", u."lastName", u.email, cp."lastReadAt"
             FROM "chat_participants" cp
             JOIN "users" u ON u.id = cp."userId"
            WHERE cp."chatRoomId" = :roomPk AND cp."userId" <> :uid
            ORDER BY u."firstName", u."lastName"`,
          { replacements: { roomPk: msg.chatRoomId, uid: userId }, type: QueryTypes.SELECT },
        );
        const sentAt = new Date((msg as any).createdAt).getTime();
        const readBy: any[] = [];
        const notRead: any[] = [];
        for (const r of rows) {
          const person = { id: r.id, firstName: r.firstName, lastName: r.lastName, email: r.email };
          const at = r.lastReadAt ? new Date(r.lastReadAt).getTime() : 0;
          if (at >= sentAt) readBy.push({ ...person, readAt: r.lastReadAt });
          else notRead.push(person);
        }
        socket.emit("getMessageInfo", { messageId: msg.id, sentAt: (msg as any).createdAt, readBy, notRead });
      } catch (error) {
        console.error("Message info error:", error);
        socket.emit("getMessageInfo", { messageId, error: "Unable to load message info." });
      }
    });

    // --------------------------------------------------------
    // 🟦 CHAT USER PROFILE (tap a name in chat)
    // --------------------------------------------------------
    // Payload: { userId }. Work-contact details only — never personal
    // records (Aadhaar, PAN, bank, addresses). Allowed for people the caller
    // shares a chat with, or could start one with (same tenant and company,
    // the same audience as UserList).
    socket.on("getChatUserProfile", async ({ userId: targetRaw }) => {
      const targetId = Number(targetRaw);
      try {
        if (!Number.isFinite(targetId)) {
          return socket.emit("getChatUserProfile", { userId: targetRaw, error: "User not found." });
        }
        const target = await User.findByPk(targetId, {
          attributes: [
            "id", "firstName", "lastName", "email", "phone", "role", "profile",
            "onlineSatus", "businessCode", "employeeCode", "tenantId", "departmentId", "status",
          ],
        }) as any;
        if (!target || target.status === "delete") {
          return socket.emit("getChatUserProfile", { userId: targetId, error: "User not found." });
        }

        const [shared]: any[] = await sequelize.query(
          `SELECT 1 FROM "chat_participants" a
             JOIN "chat_participants" b ON b."chatRoomId" = a."chatRoomId"
            WHERE a."userId" = :me AND b."userId" = :them LIMIT 1`,
          { replacements: { me: userId, them: targetId }, type: QueryTypes.SELECT },
        );
        let allowed = !!shared || targetId === userId;
        if (!allowed) {
          const me = await User.findByPk(userId, { attributes: ["tenantId"] }) as any;
          const sameTenant = me?.tenantId != null && Number(me.tenantId) === Number(target.tenantId);
          allowed = sameTenant &&
            (await membersOutsideCompany([targetId], socket.data.user?.companyId)).length === 0;
        }
        if (!allowed) {
          return socket.emit("getChatUserProfile", { userId: targetId, error: "You can't view this profile." });
        }

        const [extraRows, deptRows, commonGroups] = await Promise.all([
          sequelize.query(
            `SELECT "jobTitle", "officialEmail", "dateOfJoining", "countryCode"
               FROM "employee_extra_details" WHERE "userId" = :id LIMIT 1`,
            { replacements: { id: targetId }, type: QueryTypes.SELECT },
          ) as Promise<any[]>,
          target.departmentId
            ? (sequelize.query(
                `SELECT "deptName" FROM "departments" WHERE id = :id LIMIT 1`,
                { replacements: { id: target.departmentId }, type: QueryTypes.SELECT },
              ) as Promise<any[]>)
            : Promise.resolve([] as any[]),
          sequelize.query(
            `SELECT r."roomId", r."groupName"
               FROM "chat_rooms" r
               JOIN "chat_participants" a ON a."chatRoomId" = r.id AND a."userId" = :me
               JOIN "chat_participants" b ON b."chatRoomId" = r.id AND b."userId" = :them
              WHERE r."type" = 'group'
              ORDER BY r."groupName"`,
            { replacements: { me: userId, them: targetId }, type: QueryTypes.SELECT },
          ) as Promise<any[]>,
        ]);
        const extra = extraRows[0] ?? {};

        socket.emit("getChatUserProfile", {
          userId: targetId,
          profile: {
            id: target.id,
            firstName: target.firstName,
            lastName: target.lastName,
            email: target.email,
            phone: target.phone ?? null,
            countryCode: extra.countryCode ?? null,
            role: target.role,
            photo: target.profile ?? null,
            onlineStatus: target.onlineSatus ?? "offline",
            employeeId: target.businessCode ?? target.employeeCode ?? null,
            jobTitle: extra.jobTitle ?? null,
            officialEmail: extra.officialEmail ?? null,
            dateOfJoining: extra.dateOfJoining ?? null,
            department: deptRows[0]?.deptName ?? null,
          },
          commonGroups,
        });
      } catch (error) {
        console.error("Chat user profile error:", error);
        socket.emit("getChatUserProfile", { userId: targetId, error: "Unable to load profile." });
      }
    });

    // --------------------------------------------------------
    // 🟦 MAKE / DISMISS GROUP ADMIN
    // --------------------------------------------------------
    // Payload: { roomId, memberId, isAdmin }. Admins only; the creator always
    // stays admin.
    socket.on("setGroupAdmin", async ({ roomId, memberId, isAdmin }) => {
      try {
        const room = await ChatRoom.findOne({ where: { roomId, type: "group" } });
        if (!room) return socket.emit("setGroupAdmin", { error: "Group room not found." });
        const me = await groupMembership(room.id, userId);
        if (!me || (me as any).role !== "admin") {
          return socket.emit("setGroupAdmin", { error: "Only group admins can change admins." });
        }
        if (!isAdmin && room.createdBy != null && Number(room.createdBy) === Number(memberId)) {
          return socket.emit("setGroupAdmin", { error: "The group creator is always an admin." });
        }
        const target = await groupMembership(room.id, Number(memberId));
        if (!target) return socket.emit("setGroupAdmin", { error: "Member not found in group." });

        await target.update({ role: isAdmin ? "admin" : "member" });
        await ensureGroupHasAdmin(room.id);

        io.to(roomId).emit("groupAdminChanged", {
          roomId,
          memberId: Number(memberId),
          isAdmin: !!isAdmin,
          changedBy: userId,
        });
      } catch (error) {
        console.error("Set group admin error:", error);
        socket.emit("setGroupAdmin", { error: "Unable to change group admin." });
      }
    });

    // --------------------------------------------------------
    // 🟦 PIN / MUTE GROUP (per member)
    // --------------------------------------------------------
    socket.on("pinGroup", async ({ roomId, isPinned }) => {
      try {
        const room = await ChatRoom.findOne({ where: { roomId, type: "group" }, attributes: ["id"] });
        if (!room) return socket.emit("errorMessage", { error: "Group room not found." });
        const [count] = await ChatParticipant.update(
          { isPinned: !!isPinned },
          { where: { chatRoomId: room.id, userId } },
        );
        if (!count) return socket.emit("errorMessage", { error: "You are not a member of this group." });
        io.to(`user_${userId}`).emit("groupPinned", { roomId, isPinned: !!isPinned, success: true });
      } catch (error) {
        console.error("Pin group error:", error);
        socket.emit("errorMessage", { error: "Unable to pin group." });
      }
    });

    socket.on("muteGroup", async ({ roomId, isMuted }) => {
      try {
        const room = await ChatRoom.findOne({ where: { roomId, type: "group" }, attributes: ["id"] });
        if (!room) return socket.emit("errorMessage", { error: "Group room not found." });
        const [count] = await ChatParticipant.update(
          { isMuted: !!isMuted },
          { where: { chatRoomId: room.id, userId } },
        );
        if (!count) return socket.emit("errorMessage", { error: "You are not a member of this group." });
        io.to(`user_${userId}`).emit("groupMuted", { roomId, isMuted: !!isMuted });
      } catch (error) {
        console.error("Mute group error:", error);
        socket.emit("errorMessage", { error: "Unable to mute group." });
      }
    });

    // --------------------------------------------------------
    // 🟦 UPDATE GROUP NAME
    // --------------------------------------------------------
    socket.on("updateGroupName", async ({ roomId, newName }) => {
      try {
        if (!newName || newName.trim() === "") {
          return socket.emit("updateGroupName", { error: "Group name cannot be empty." });
        }

        const room = await ChatRoom.findOne({ where: { roomId, type: "group" } });
        if (!room) {
          return socket.emit("updateGroupName", { error: "Group room not found." });
        }

        // Verify if the requester is part of the group
        const isParticipant = await ChatParticipant.findOne({
          where: { chatRoomId: room.id, userId },
        });

        if (!isParticipant) {
          return socket.emit("updateGroupName", { error: "You are not a member of this group." });
        }

        // Update the group name
        room.groupName = newName.trim();
        await room.save();

        // Notify everyone in the group about the name change
        io.to(roomId).emit("updateGroupName", {
          roomId,
          newName: room.groupName,
          updatedBy: userId
        });

      } catch (error) {
        console.error("Update group name error:", error);
        socket.emit("updateGroupName", { error: "Unable to update group name." });
      }
    });

    // --------------------------------------------------------
    // 🟦 DELETE GROUP
    // --------------------------------------------------------
    socket.on("deleteGroup", async ({ roomId }) => {
      try {
        const room = await ChatRoom.findOne({ where: { roomId, type: "group" } });
        if (!room) {
          return socket.emit("deleteGroup", { error: "Group room not found." });
        }

        // Verify if the requester is part of the group
        const isParticipant = await ChatParticipant.findOne({
          where: { chatRoomId: room.id, userId },
        });

        if (!isParticipant) {
          return socket.emit("deleteGroup", { error: "You are not a member of this group." });
        }

        // FIX: previously any participant could delete the whole group for
        // everyone, not just its creator. Restrict to the creator — but only
        // for groups that actually have one on record: createdBy didn't
        // exist before this, so every group created before it shipped has
        // createdBy === null and keeps the original "any member" behavior
        // rather than becoming permanently undeletable by anyone.
        if (room.createdBy != null && Number(room.createdBy) !== userId) {
          return socket.emit("deleteGroup", { error: "Only the group creator can delete this group." });
        }

        // Delete messages
        await Message.destroy({ where: { chatRoomId: room.id } });

        // Delete all participants
        await ChatParticipant.destroy({ where: { chatRoomId: room.id } });

        // Delete the room itself
        await room.destroy();

        // Notify everyone in the group before dropping them
        io.to(roomId).emit("groupDeleted", {
          roomId,
          message: "Group has been deleted.",
          deletedBy: userId
        });

        // Force all sockets to leave the room
        io.in(roomId).socketsLeave(roomId);

      } catch (error) {
        console.error("Delete group error:", error);
        socket.emit("deleteGroup", { error: "Unable to delete group." });
      }
    });

    // --------------------------------------------------------
    socket.on("disconnect", async (reason) => {
      console.log(`SOCKET: Disconnected socketId: ${socket.id}, userId: ${userId} — reason: ${reason}`);
      const isFullyOffline = removeUserSocket(userId, socket.id);
      if (isFullyOffline) {
        await User.update({ onlineSatus: "offline" }, { where: { id: userId } });
        // 📡 Broadcast this user's offline status to ALL connected clients
        io.emit("userStatusChange", { userId, onlineSatus: "offline" });
      }
    });
  });
};
