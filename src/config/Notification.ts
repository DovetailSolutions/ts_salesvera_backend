import fs from "fs";
import path from "path";
import admin from "firebase-admin";
import { Op } from "sequelize";

// ✅ Initialize Firebase Admin SDK
//
// The service-account JSON is gitignored, and `tsc` never copies it into
// dist/ (it is loaded with require(), not imported). So the old hard-coded
// require("../Notigication/<file>.json") worked under `npm run dev` (src/)
// but resolved to dist/Notigication/<file>.json in production, which never
// exists — Firebase stayed uninitialised and every push failed silently.
//
// Credentials are now looked up, in order:
//   1. FIREBASE_SERVICE_ACCOUNT   — the JSON itself (raw, or base64-encoded)
//   2. FIREBASE_SERVICE_ACCOUNT_PATH / GOOGLE_APPLICATION_CREDENTIALS — a file path
//   3. the legacy file name, in dist/Notigication OR src/Notigication
const LEGACY_FILE = "salesvera-firebase-adminsdk-fbsvc-28c5e29ae4.json";

const loadServiceAccount = (): { account: admin.ServiceAccount; source: string } | null => {
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (inline) {
    const text = inline.startsWith("{") ? inline : Buffer.from(inline, "base64").toString("utf8");
    return { account: JSON.parse(text), source: "FIREBASE_SERVICE_ACCOUNT env" };
  }
  const candidates = [
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    process.env.GOOGLE_APPLICATION_CREDENTIALS,
    path.resolve(__dirname, "../Notigication", LEGACY_FILE),
    path.resolve(process.cwd(), "src/Notigication", LEGACY_FILE),
    path.resolve(process.cwd(), "dist/Notigication", LEGACY_FILE),
  ].filter((p): p is string => !!p && p.trim() !== "");
  for (const p of candidates) {
    const abs = path.resolve(p);
    if (fs.existsSync(abs)) {
      return { account: JSON.parse(fs.readFileSync(abs, "utf8")), source: abs };
    }
  }
  return null;
};

try {
  if (!admin.apps.length) {
    const loaded = loadServiceAccount();
    if (!loaded) {
      console.error(
        "❌ Firebase credentials NOT found — push notifications are DISABLED. " +
          "Set FIREBASE_SERVICE_ACCOUNT (JSON or base64) or FIREBASE_SERVICE_ACCOUNT_PATH in .env."
      );
    } else {
      admin.initializeApp({ credential: admin.credential.cert(loaded.account) });
      console.log(`🔥 Firebase Admin SDK initialized (credentials: ${loaded.source}).`);
    }
  }
} catch (error: any) {
  console.error("❌ Firebase Admin initialization error:", error?.message || error);
}

export const isFirebaseReady = () => admin.apps.length > 0;

// FCM error codes meaning the token is dead for good — the app was
// uninstalled, the token rotated, or it belongs to another Firebase project.
const DEAD_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/mismatched-credential",
]);

// Deactivate dead tokens so they stop being sent to (and stop hiding the
// real failure count in the logs).
const deactivateTokens = async (tokens: string[]) => {
  if (tokens.length === 0) return;
  try {
    await Device.update({ isActive: false }, { where: { deviceToken: { [Op.in]: tokens } } });
    console.warn(`🧹 Deactivated ${tokens.length} dead FCM token(s).`);
  } catch (err: any) {
    console.error("⚠️ Could not deactivate dead FCM tokens:", err?.message || err);
  }
};

export interface NotifyPayload {
  token: string | string[]; // accepts single or multiple
  title: string;
  body: string;
  data?: Record<string, string>; // optional
}

export const  sendPushNotification = async ({
  token,
  title,
  body,
  data = {},
}: NotifyPayload) => {
  try {
    if (!token || (Array.isArray(token) && token.length === 0)) {
      return { success: false, error: "No valid tokens provided" };
    }
    if (!isFirebaseReady()) {
      console.error("❌ Push skipped: Firebase Admin is not initialised (credentials missing).");
      return { success: false, error: "Firebase not configured" };
    }

    // ✅ Case A → Single Device
    if (typeof token === "string") {
      const message: admin.messaging.Message = {
        token,
        notification: { title, body },
        data,
        android: {
          priority: "high",
          notification: {
            sound: "default",
            channelId: "notifications", // the app's high-importance channel (heads-up)
            clickAction: "FLUTTER_NOTIFICATION_CLICK", // or your app's action
          },
        },
        apns: {
          payload: {
            aps: {
              sound: "default",
              badge: 1,
            },
          },
        },
      };

      const response = await admin.messaging().send(message);
      console.log("✅ Push sent to single device:", response);
      return { success: true, response };
    }

    // ✅ Case B → Multiple Devices (Multicast)
    else if (Array.isArray(token)) {
      const message: admin.messaging.MulticastMessage = {
        tokens: token,
        notification: { title, body },
        data,
        android: {
          priority: "high",
          notification: {
            sound: "default",
            channelId: "notifications", // the app's high-importance channel (heads-up)
          },
        },
        apns: {
          payload: {
            aps: {
              sound: "default",
              badge: 1,
            },
          },
        },
      };

      const response = await admin.messaging().sendEachForMulticast(message);
      console.log(`✅ Push sent to ${response.successCount} devices. Failures: ${response.failureCount}`);

      // Previously only the failure COUNT was logged, so the reason (bad
      // credentials, dead token, APNs not configured, …) was never visible.
      if (response.failureCount > 0) {
        const dead: string[] = [];
        response.responses.forEach((r, i) => {
          if (r.success) return;
          const code = r.error?.code || "unknown";
          console.error(`   ↳ token …${token[i].slice(-8)} failed: ${code} — ${r.error?.message}`);
          if (DEAD_TOKEN_CODES.has(code)) dead.push(token[i]);
        });
        await deactivateTokens(dead);
      }
      return { success: true, response };
    }

    return { success: false, error: "Invalid token type" };
  } catch (error: any) {
    console.error("❌ Push send error:", error?.code || "", error?.message || error);
    if (typeof token === "string" && DEAD_TOKEN_CODES.has(error?.code)) await deactivateTokens([token]);
    return { success: false, error };
  }
};


import { Request, Response } from "express";
import { Device } from "../config/dbConnection";

export const sendNewChatNotification = async (req: Request, res: Response): Promise<void> => {
  console.log("--------------------------------------------------");
  console.log("📨 Incoming Request to sendNewChatNotification");
  try {
    const { receiverId, title, body, data = {} } = req.body;
    console.log(`👤 Target Receiver ID: ${receiverId}`);
    console.log(`📝 Title: ${title} | Body: ${body}`);

    if (!receiverId || !title || !body) {
      console.warn("⚠️ Missing required fields in request body.");
      res.status(400).json({ success: false, message: "receiverId, title, and body are required" });
      return;
    }

    // 1️⃣ Find all active devices for this user
    console.log(`🔍 Fetching active devices from DB for user ${receiverId}...`);
    const devices = await Device.findAll({
      where: {
        userId: Number(receiverId),
        isActive: true
      }
    });

    if (devices.length === 0) {
      console.log(`📵 No active devices found in DB for user ${receiverId}.`);
      res.status(200).json({ success: true, message: "No devices found, no push sent." });
      return;
    }

    console.log(`✅ Found ${devices.length} active device(s).`);

    const tokens = devices.map(d => d.deviceToken).filter(t => !!t);
    console.log(`🎫 Tokens extracted: ${tokens.length}`);

    if (tokens.length === 0) {
      console.warn("⚠️ No valid device tokens found even though devices exist.");
      res.status(200).json({ success: true, message: "No valid tokens found." });
      return;
    }

    // Prepare data payload for Firebase
    const firebaseData: Record<string, string> = {};
    Object.entries(data).forEach(([key, value]) => {
      firebaseData[key] = String(value);
    });
    // Add type if provided
    if (req.body.type) {
      firebaseData.type = String(req.body.type);
    } else {
      firebaseData.type = "chat"; // Default to chat since it's sendNewChatNotification
    }

    // 3️⃣ Send Push Notification
    console.log("🚀 Triggering Firebase Cloud Messaging...");
    const result = await sendPushNotification({
      token: tokens,
      title,
      body,
      data: firebaseData
    });

    if (result.success) {
      console.log("✨ Firebase push notification generated and sent successfully!");
      res.status(200).json({ success: true, message: "Chat notification sent to devices", result });
    } else {
      console.error("❌ Firebase failed to send notification:", result.error);
      res.status(500).json({ success: false, message: "Failed to send push notification", error: result.error });
    }

  } catch (error) {
    console.error("❌ sendNewChatNotification Critical Error:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
  console.log("--------------------------------------------------");
};
