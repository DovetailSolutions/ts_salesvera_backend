import crypto from "crypto";
import { ServiceError } from "../shared/serviceError";

// ============================================================
// Digital business card — pure input rules, vCard and HTML escaping.
// No database, so tests/unit/digitalCardValidation.test.ts loads it directly.
// ============================================================

// The only link a card shows (LinkedIn / Instagram / Facebook / X were dropped).
export const SOCIAL_FIELDS = ["website"] as const;
export type SocialField = (typeof SOCIAL_FIELDS)[number];

export const SOCIAL_LABELS: Record<SocialField, string> = {
  website: "Website",
};

export const MAX_URL = 255;
export const MAX_JOB_TITLE = 100;
export const MAX_BIO = 300;
export const MAX_VISITOR_NAME = 100;
export const MAX_VISITOR_COMPANY = 150;
export const MAX_VISITOR_MESSAGE = 500;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INDIA_MOBILE_RE = /^[6-9]\d{9}$/;

/** The website link: "acme.in" → "https://acme.in/"; "" / null → null; bad value → 400. */
export const parseSocial = (field: SocialField, value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ServiceError(`${SOCIAL_LABELS[field]} must be text`, 400, { field });
  const raw = value.trim();
  if (!raw) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new ServiceError(`Please enter a valid ${SOCIAL_LABELS[field]} link`, 400, { field });
  }
  const host = url.hostname.toLowerCase();
  if (!["http:", "https:"].includes(url.protocol) || !host.includes(".") || url.username || url.password) {
    throw new ServiceError(`Please enter a valid ${SOCIAL_LABELS[field]} link`, 400, { field });
  }
  const out = url.toString();
  if (out.length > MAX_URL) throw new ServiceError(`${SOCIAL_LABELS[field]} link is too long`, 400, { field });
  return out;
};

const optionalText = (value: unknown, field: string, label: string, max: number): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ServiceError(`${label} must be text`, 400, { field });
  const s = value.replace(/\s+/g, " ").trim();
  if (s.length > max) throw new ServiceError(`${label} is too long (max ${max} characters)`, 400, { field });
  return s || null;
};

const optionalBool = (value: unknown, field: string): boolean => {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  throw new ServiceError(`${field} must be true or false`, 400, { field });
};

export const EDITABLE_FIELDS = ["enabled", "jobTitle", "bio", "showPhone", "showEmail", ...SOCIAL_FIELDS] as const;

/** PATCH body → only the fields that were sent, validated. Unknown fields → 400. */
export const parseCardUpdate = (body: any): Record<string, any> => {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ServiceError("Nothing to update", 400);
  const unknown = Object.keys(body).filter((k) => !(EDITABLE_FIELDS as readonly string[]).includes(k));
  if (unknown.length) throw new ServiceError(`These fields can't be changed: ${unknown.join(", ")}`, 400, { fields: unknown });
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  const out: Record<string, any> = {};
  for (const k of ["enabled", "showPhone", "showEmail"]) if (has(k)) out[k] = optionalBool(body[k], k);
  if (has("jobTitle")) out.jobTitle = optionalText(body.jobTitle, "jobTitle", "Job title", MAX_JOB_TITLE);
  if (has("bio")) out.bio = optionalText(body.bio, "bio", "About", MAX_BIO);
  for (const f of SOCIAL_FIELDS) if (has(f)) out[f] = parseSocial(f, body[f]);
  if (!Object.keys(out).length) throw new ServiceError("Nothing to update", 400);
  return out;
};

/** A new random public code: 12 URL-safe characters (~72 bits), not guessable. */
export const newCardCode = (): string => crypto.randomBytes(9).toString("base64url");

export const isCardCode = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{8,24}$/.test(value);

// ── Visitor's "share your contact" form ──────────────────────────────────

export interface VisitorContact {
  name: string;
  mobile: string | null;
  email: string | null;
  companyName: string | null;
  message: string | null;
}

/** "+91 98765 43210", "919876543210", "09876543210" → "9876543210". */
export const normalizeIndianMobile = (value: unknown): string | null => {
  let d = String(value ?? "").replace(/\D/g, "");
  if (!d) return null;
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d;
};

/** Form fields → a contact; every problem is reported as one 400 with field errors. */
export const parseVisitorContact = (body: any): VisitorContact => {
  const errors: Record<string, string> = {};
  const text = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

  const name = text(body?.name);
  if (!name) errors.name = "Please enter your name";
  else if (name.length > MAX_VISITOR_NAME) errors.name = `Name is too long (max ${MAX_VISITOR_NAME} characters)`;

  const mobileRaw = text(body?.mobile);
  const mobile = mobileRaw ? normalizeIndianMobile(mobileRaw) : null;
  if (mobileRaw && (!mobile || !INDIA_MOBILE_RE.test(mobile))) errors.mobile = "Please enter a valid 10-digit mobile number";

  const email = text(body?.email).toLowerCase() || null;
  if (email && (!EMAIL_RE.test(email) || email.length > 255)) errors.email = "Please enter a valid email address";

  if (!mobileRaw && !email) errors.mobile = "Please enter your mobile number or email";

  const companyName = text(body?.companyName) || null;
  if (companyName && companyName.length > MAX_VISITOR_COMPANY) errors.companyName = "Company name is too long";

  const message = typeof body?.message === "string" ? body.message.trim() || null : null;
  if (message && message.length > MAX_VISITOR_MESSAGE) errors.message = `Message is too long (max ${MAX_VISITOR_MESSAGE} characters)`;

  if (Object.keys(errors).length) throw new ServiceError(Object.values(errors)[0], 400, { errors });
  return { name, mobile: mobile && INDIA_MOBILE_RE.test(mobile) ? mobile : null, email, companyName, message };
};

/** Bots fill every field; people never see this one. */
export const isHoneypotFilled = (body: any): boolean =>
  typeof body?.fax_number === "string" && body.fax_number.trim() !== "";

// ── vCard 3.0 ─────────────────────────────────────────────────────────────

const vEscape = (s: string) => s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/([,;])/g, "\\$1");

export interface VCardInput {
  firstName: string;
  lastName: string;
  organization?: string | null;
  title?: string | null;
  phone?: string | null;
  email?: string | null;
  urls?: string[];
  note?: string | null;
  cardUrl?: string | null;
}

export const buildVCard = (c: VCardInput): string => {
  const full = [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || "Contact";
  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `N:${vEscape(c.lastName || "")};${vEscape(c.firstName || "")};;;`,
    `FN:${vEscape(full)}`,
  ];
  if (c.organization) lines.push(`ORG:${vEscape(c.organization)}`);
  if (c.title) lines.push(`TITLE:${vEscape(c.title)}`);
  if (c.phone) lines.push(`TEL;TYPE=CELL:${c.phone.replace(/[^\d+]/g, "")}`);
  if (c.email) lines.push(`EMAIL;TYPE=INTERNET:${vEscape(c.email)}`);
  for (const u of c.urls ?? []) lines.push(`URL:${u}`);
  if (c.cardUrl) lines.push(`URL;TYPE=Card:${c.cardUrl}`);
  if (c.note) lines.push(`NOTE:${vEscape(c.note)}`);
  lines.push("END:VCARD");
  return lines.join("\r\n") + "\r\n";
};

// ── HTML ──────────────────────────────────────────────────────────────────

export const escapeHtml = (value: unknown): string =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
