import crypto from "crypto";
import { Router, Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { cardContactLimiter, cardContactPerCardLimiter, cardViewLimiter } from "../../config/security";
import { ServiceError } from "../shared/serviceError";
import * as CardService from "./digitalCard.service";
import { renderCardPage, renderThanksPage, renderUnavailablePage } from "./digitalCard.page";
import { isCardCode, isHoneypotFilled, parseVisitorContact } from "./digitalCard.validation";

// ============================================================
// Digital business card (QR) — see digitalCard.service.ts.
//
// App (mounted on /api):
//   GET   /digital-card/me             my card (created on first call) + QR link + preview
//   PATCH /digital-card/me             { enabled, jobTitle, bio, showPhone, showEmail, website }
//   POST  /digital-card/me/regenerate  new code — the old QR stops working
//
// Public, no login (mounted on /card) — what the QR code opens:
//   GET   /card/:code           profile page (HTML)
//   GET   /card/:code/vcard     .vcf "save contact"
//   POST  /card/:code/contact   visitor shares their contact → client + lead
//
// The QR link's origin is PUBLIC_CARD_BASE_URL (e.g. https://api.salesvera.com),
// or else the origin the app called.
// ============================================================

const send = (res: Response, status: number, message: string, data: any = {}) =>
  res.status(status).json({ success: status < 400, code: status, message, data });

const fail = (res: Response, error: unknown) => {
  if (error instanceof ServiceError) return send(res, error.status || 400, error.message, error.meta ?? {});
  console.error("digital card:", error);
  return send(res, 500, "Something went wrong. Please try again.");
};

const callerOf = (req: Request): CardService.Caller => {
  const u = req.userData as JwtPayload;
  return {
    userId: Number(u.userId),
    role: String(u.role),
    companyId: (u as any).companyId ? Number((u as any).companyId) : null,
  };
};

export const publicBaseUrl = (req: Request): string => {
  const configured = String(process.env.PUBLIC_CARD_BASE_URL || "").trim();
  if (configured) return configured.replace(/\/+$/, "");
  return `${req.protocol}://${req.get("host")}`;
};

// ── App ──────────────────────────────────────────────────────────────────
export const digitalCardApiRoutes = Router();

digitalCardApiRoutes.get("/digital-card/me", tokenCheck, async (req, res) => {
  try {
    send(res, 200, "My digital card", await CardService.getMyCard(callerOf(req), publicBaseUrl(req)));
  } catch (error) {
    fail(res, error);
  }
});

digitalCardApiRoutes.patch("/digital-card/me", tokenCheck, async (req, res) => {
  try {
    send(res, 200, "Digital card updated", await CardService.updateMyCard(callerOf(req), req.body, publicBaseUrl(req)));
  } catch (error) {
    fail(res, error);
  }
});

digitalCardApiRoutes.post("/digital-card/me/regenerate", tokenCheck, async (req, res) => {
  try {
    send(res, 200, "New QR code created. Your old QR code no longer works.", await CardService.regenerateMyCode(callerOf(req), publicBaseUrl(req)));
  } catch (error) {
    fail(res, error);
  }
});

// ── Public page ──────────────────────────────────────────────────────────
export const digitalCardPublicRoutes = Router();

/** Per-response nonce + a CSP that allows only our one <style> block and https images. */
const htmlHeaders = (res: Response): string => {
  const nonce = crypto.randomBytes(16).toString("base64");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; img-src https: data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
  );
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  return nonce;
};

const unavailable = (res: Response) => {
  const nonce = htmlHeaders(res);
  res.status(404).send(renderUnavailablePage(nonce));
};

const pageError = (res: Response, error: unknown) => {
  console.error("digital card page:", error);
  const nonce = htmlHeaders(res);
  res.status(500).send(renderUnavailablePage(nonce));
};

digitalCardPublicRoutes.get("/:code", cardViewLimiter, async (req, res) => {
  try {
    const code = req.params.code;
    const card = isCardCode(code) ? await CardService.findPublicCard(code) : null;
    if (!card) return unavailable(res);
    await CardService.countView(card.card);
    const nonce = htmlHeaders(res);
    res.status(200).send(renderCardPage(nonce, card));
  } catch (error) {
    pageError(res, error);
  }
});

digitalCardPublicRoutes.get("/:code/vcard", cardViewLimiter, async (req, res) => {
  try {
    const code = req.params.code;
    const card = isCardCode(code) ? await CardService.findPublicCard(code) : null;
    if (!card) return unavailable(res);
    const fileName = (card.name.replace(/[^A-Za-z0-9 _-]/g, "").trim().replace(/\s+/g, "_") || "contact") + ".vcf";
    res.setHeader("Content-Type", "text/vcard; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Cache-Control", "no-store");
    res.status(200).send(CardService.vCardOf(card, publicBaseUrl(req)));
  } catch (error) {
    pageError(res, error);
  }
});

digitalCardPublicRoutes.post("/:code/contact", cardContactLimiter, cardContactPerCardLimiter, async (req, res) => {
  const code = req.params.code;
  let card: CardService.PublicCard | null = null;
  try {
    card = isCardCode(code) ? await CardService.findPublicCard(code) : null;
    if (!card) return unavailable(res);
    // A bot filled the hidden field: show "thanks", save nothing.
    if (isHoneypotFilled(req.body)) {
      const nonce = htmlHeaders(res);
      return res.status(200).send(renderThanksPage(nonce, card));
    }
    const contact = parseVisitorContact(req.body);
    await CardService.submitVisitorContact(card, contact);
    const nonce = htmlHeaders(res);
    res.status(200).send(renderThanksPage(nonce, card));
  } catch (error) {
    if (!card) return pageError(res, error);
    const values: Record<string, string> = {};
    for (const k of ["name", "mobile", "email", "companyName", "message"]) {
      const v = req.body?.[k];
      if (typeof v === "string") values[k] = v.slice(0, 600);
    }
    if (!(error instanceof ServiceError)) console.error("digital card contact:", error);
    const nonce = htmlHeaders(res);
    const known = error instanceof ServiceError;
    res.status(known ? error.status || 400 : 500).send(
      renderCardPage(nonce, card, {
        values,
        errors: known ? (error.meta?.errors as Record<string, string>) ?? {} : {},
        message: known ? error.message : "Something went wrong. Please try again.",
      })
    );
  }
});
