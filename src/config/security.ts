import type { Express, Request, Response } from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import { JWT_SECRET } from "./env";

// ============================================================
// HTTP hardening: security headers (helmet) + rate limits.
//
// Rate limits (per server process, in memory — with several server
// instances behind a load balancer, move the store to Redis):
//   login            10 failed tries / 15 min per IP + email
//                    (+ 100 per IP, so one IP can't spray many emails)
//   forgot-password  5  / 15 min per IP + email
//   verify / reset   15 / 15 min per IP + email
//   register         20 / hour per IP
//   contact form     10 / hour per IP
//   refresh token    60 / 15 min per IP
//   digital card     page 120 / 5 min per IP; contact form 10 / hour per IP
//                    and 60 / hour per card
//   whole API        1000 / 5 min per signed-in user (by user, not IP —
//                    a whole office shares one IP), 300 / 5 min per IP
//                    for calls without a valid token
// Over the limit → 429 { success:false, code:429, message, data.retryAfterSeconds }
// plus standard RateLimit-* and Retry-After headers.
//
// .env:
//   TRUST_PROXY=1            hops of reverse proxy in front (nginx / LB) so
//                            the real client IP is used; 0 when the app is
//                            reached directly. Default 1.
//   RATE_LIMIT_DISABLED=true turn every limit off (load tests, seeding)
//   RATE_LIMIT_API_MAX=1000  per-user cap for the whole API (per 5 min)
// ============================================================

const env = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};
const DISABLED = String(process.env.RATE_LIMIT_DISABLED || "").toLowerCase() === "true";

const ipOf = (req: Request) => String(req.ip || req.socket?.remoteAddress || "unknown");
const emailOf = (req: Request) => String((req.body as any)?.email ?? "").replace(/\s+/g, "").toLowerCase();

// Signed-in caller → their user id (token checked, so it can't be faked);
// anyone else → their IP.
const userOrIp = (req: Request): string => {
  const h = req.headers.authorization;
  if (h && h.startsWith("Bearer ")) {
    try {
      const d: any = jwt.verify(h.slice(7), JWT_SECRET);
      const id = d?.userId ?? d?.id;
      if (id && d?.type !== "refresh") return `u:${id}`;
    } catch {
      /* invalid / expired → treated as anonymous */
    }
  }
  return `ip:${ipOf(req)}`;
};

const tooMany = (message: string) => (req: Request, res: Response, _next: any, options: any) => {
  const reset: Date | undefined = (req as any).rateLimit?.resetTime;
  const retryAfterSeconds = reset ? Math.max(1, Math.ceil((reset.getTime() - Date.now()) / 1000)) : Math.ceil(options.windowMs / 1000);
  const mins = Math.ceil(retryAfterSeconds / 60);
  res.status(429).json({
    success: false,
    code: 429,
    message: `${message} Please try again in ${mins} minute${mins === 1 ? "" : "s"}.`,
    data: { code: "RATE_LIMITED", retryAfterSeconds },
  });
};

const limiter = (o: { windowMin: number; max: number; key: (r: Request) => string; message: string; skipSuccess?: boolean }) =>
  rateLimit({
    windowMs: o.windowMin * 60 * 1000,
    limit: o.max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: o.key,
    skipSuccessfulRequests: !!o.skipSuccess,
    skip: () => DISABLED,
    handler: tooMany(o.message),
  });

export const loginLimiter = limiter({
  windowMin: 15, max: 10, skipSuccess: true,
  key: (r) => `login:${ipOf(r)}:${emailOf(r)}`,
  message: "Too many failed login attempts.",
});
export const loginIpLimiter = limiter({
  windowMin: 15, max: 100, skipSuccess: true,
  key: (r) => `login-ip:${ipOf(r)}`,
  message: "Too many failed login attempts from this network.",
});
export const forgotLimiter = limiter({
  windowMin: 15, max: 5,
  key: (r) => `forgot:${ipOf(r)}:${emailOf(r)}`,
  message: "Too many password reset requests.",
});
export const otpLimiter = limiter({
  windowMin: 15, max: 15,
  key: (r) => `otp:${ipOf(r)}:${emailOf(r)}`,
  message: "Too many OTP attempts.",
});
export const registerLimiter = limiter({
  windowMin: 60, max: 20,
  key: (r) => `register:${ipOf(r)}`,
  message: "Too many sign-up attempts.",
});
export const contactLimiter = limiter({
  windowMin: 60, max: 10,
  key: (r) => `contact:${ipOf(r)}`,
  message: "Too many messages sent.",
});
// Public digital card pages (/card/<code>, modules/digitalCard): no login, so per IP.
export const cardViewLimiter = limiter({
  windowMin: 5, max: 120,
  key: (r) => `card-view:${ipOf(r)}`,
  message: "Too many requests.",
});
export const cardContactLimiter = limiter({
  windowMin: 60, max: 10,
  key: (r) => `card-contact:${ipOf(r)}`,
  message: "Too many contacts shared.",
});
// …and per card, so one card can't be flooded from many IPs.
export const cardContactPerCardLimiter = limiter({
  windowMin: 60, max: 60,
  key: (r) => `card-contact-card:${String((r.params as any)?.code ?? "")}`,
  message: "This card has received too many contacts.",
});
export const refreshLimiter = limiter({
  windowMin: 15, max: 60,
  key: (r) => `refresh:${ipOf(r)}`,
  message: "Too many session refreshes.",
});
const apiUserLimiter = limiter({
  windowMin: 5, max: env("RATE_LIMIT_API_MAX", 1000),
  key: userOrIp,
  message: "Too many requests.",
});
// Calls without a valid token get the tighter per-IP cap.
const apiAnonLimiter = limiter({
  windowMin: 5, max: 300,
  key: (r) => `anon:${ipOf(r)}`,
  message: "Too many requests.",
});

/** Call once, right after `const app = express()` and before any route. */
export const applySecurity = (app: Express) => {
  const hops = process.env.TRUST_PROXY === undefined ? 1 : Number(process.env.TRUST_PROXY);
  app.set("trust proxy", Number.isFinite(hops) ? hops : 1);

  app.use(
    helmet({
      // Photos / files under /uploads are shown by the web app on another
      // origin — allow that (helmet's default "same-origin" would block it).
      crossOriginResourcePolicy: { policy: "cross-origin" },
      // JSON API: no HTML is served, so a strict CSP costs nothing.
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    })
  );

  // Auth endpoints (web /admin and mobile /api share the same paths).
  for (const base of ["/admin", "/api"]) {
    app.post(`${base}/login`, loginIpLimiter, loginLimiter);
    app.post(`${base}/forgot-password`, forgotLimiter);
    app.post([`${base}/verify-otp`, `${base}/reset-password`], otpLimiter);
    app.post(`${base}/register`, registerLimiter);
    app.all(`${base}/refreshtoken`, refreshLimiter);
  }
  app.post("/api/contact-query", contactLimiter);

  // Everything else under /admin and /api.
  app.use(["/admin", "/api"], (req, res, next) =>
    userOrIp(req).startsWith("u:") ? apiUserLimiter(req, res, next) : apiAnonLimiter(req, res, next)
  );
};
