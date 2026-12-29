import { ServiceError } from "../shared/serviceError";
import { parseStuckDays } from "./lead.insights.rules";
import { LEAD_SOURCES, LEAD_STATUSES, LeadSource, LeadStatus, MANUAL_STATUSES } from "./lead.constants";

// ============================================================
// Pure input parsing / business rules for the Leads module — no database,
// so tests/unit/leadValidation.test.ts covers them directly.
// ============================================================

export const MAX_NOTES = 2000;
export const MAX_PRODUCTS = 50;
export const MAX_QUANTITY = 1_000_000;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 20;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date in India (YYYY-MM-DD) — follow-up dates are calendar dates in IST. */
export const todayIST = (now: Date = new Date()): string =>
  new Date(now.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

/** A real calendar date in YYYY-MM-DD form (rejects 2026-02-30). */
export const isValidDateString = (value: unknown): value is string => {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

// "Walk-in", "walk in", "WALK_IN" → "walk_in".
const SOURCE_ALIASES: Record<string, LeadSource> = {
  walk_in: "walk_in", walkin: "walk_in",
  referral: "referral", reference: "referral",
  call: "call", phone: "call",
  visit: "visit",
  other: "other",
  qr_scan: "qr_scan", qr: "qr_scan", qrscan: "qr_scan",
};

export const SOURCE_LABELS: Record<LeadSource, string> = {
  walk_in: "Walk-in",
  referral: "Referral",
  call: "Call",
  visit: "Visit",
  other: "Other",
  qr_scan: "QR scan",
};

export const STATUS_LABELS: Record<LeadStatus, string> = {
  new: "New",
  contacted: "Contacted",
  interested: "Interested",
  won: "Won",
  lost: "Lost",
};

/** Optional lead source: null/"" → null; unknown value → 400. */
export const parseSource = (value: unknown): LeadSource | null => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new ServiceError("Lead source must be one of: Walk-in, Referral, Call, Visit, Other", 400, { field: "source" });
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const source = SOURCE_ALIASES[key] ?? SOURCE_ALIASES[key.replace(/_/g, "")];
  if (!source || !(LEAD_SOURCES as readonly string[]).includes(source)) {
    throw new ServiceError("Lead source must be one of: Walk-in, Referral, Call, Visit, Other", 400, { field: "source" });
  }
  return source;
};

export const parseNotes = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ServiceError("Notes must be text", 400, { field: "notes" });
  const notes = value.trim();
  if (notes.length > MAX_NOTES) throw new ServiceError(`Notes are too long (max ${MAX_NOTES} characters)`, 400, { field: "notes" });
  return notes || null;
};

/** Optional follow-up date: must be a real YYYY-MM-DD date, today or later (IST). */
export const parseFollowUpDate = (value: unknown, today: string = todayIST()): string | null => {
  if (value === undefined || value === null || value === "") return null;
  if (!isValidDateString(value)) {
    throw new ServiceError("Next follow-up date must be a valid date (YYYY-MM-DD)", 400, { field: "nextFollowUpDate" });
  }
  if (value < today) {
    throw new ServiceError("Next follow-up date can't be in the past", 400, { field: "nextFollowUpDate" });
  }
  return value;
};

export interface ProductLine {
  productId: number;
  quantity: number;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Products interested in: [{ productId, quantity }]. Only inventory ids are
 * accepted (a typed name is refused); the same item twice is merged.
 */
export const parseProducts = (value: unknown): ProductLine[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ServiceError("Products must be a list of { productId, quantity }", 400, { field: "products" });
  if (value.length > MAX_PRODUCTS) throw new ServiceError(`A lead can have at most ${MAX_PRODUCTS} products`, 400, { field: "products" });
  const merged = new Map<number, number>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") throw new ServiceError("Each product must be { productId, quantity }", 400, { field: "products" });
    const productId = Number((raw as any).productId);
    if (!Number.isInteger(productId) || productId <= 0) {
      throw new ServiceError("Pick products from your inventory — a valid productId is required", 400, { field: "products" });
    }
    const quantity = Number((raw as any).quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new ServiceError("Quantity must be greater than zero", 400, { field: "products", productId });
    }
    if (quantity > MAX_QUANTITY) throw new ServiceError(`Quantity is too large (max ${MAX_QUANTITY})`, 400, { field: "products", productId });
    merged.set(productId, round3((merged.get(productId) ?? 0) + quantity));
  }
  return Array.from(merged, ([productId, quantity]) => ({ productId, quantity }));
};

export const parsePositiveId = (value: unknown, label: string): number => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError(`Valid ${label} is required`, 400, { field: label });
  return id;
};

/** Status a person may set by hand. */
export const parseManualStatus = (value: unknown): LeadStatus => {
  const status = String(value ?? "").trim().toLowerCase() as LeadStatus;
  if (!MANUAL_STATUSES.includes(status)) {
    throw new ServiceError("Status must be one of: New, Contacted, Interested, Won, Lost", 400, { field: "status" });
  }
  return status;
};

/**
 * Which open lead of the same customer + owner a new lead would duplicate:
 * one that has its products already. If even one product isn't on any open
 * lead → null, a separate lead is fine. A new lead without products can't be
 * told apart, so any open lead counts.
 */
export const findDuplicateLead = (
  productIds: number[],
  openLeads: { id: number; productIds: number[] }[]
): { leadId: number; sharedProductIds: number[] } | null => {
  if (!productIds.length) return openLeads.length ? { leadId: openLeads[0].id, sharedProductIds: [] } : null;
  const taken = new Set(openLeads.flatMap((l) => l.productIds));
  if (productIds.some((id) => !taken.has(id))) return null;
  for (const lead of openLeads) {
    const shared = productIds.filter((id) => lead.productIds.includes(id));
    if (shared.length) return { leadId: lead.id, sharedProductIds: shared };
  }
  return null;
};

/** A lead is closed once its sales order exists — not merely by being Won. */
export const assertNotClosed = (lead: { salesOrderId?: number | null }) => {
  if (lead.salesOrderId) throw new ServiceError("This lead is Won (a sales order was created) and is closed", 409, { code: "LEAD_CLOSED" });
};

/** Checks a manual status change of a lead that isn't closed. */
export const assertStatusChange = (from: LeadStatus, to: LeadStatus) => {
  if (from === to) throw new ServiceError(`The lead is already ${STATUS_LABELS[to]}`, 400, { code: "SAME_STATUS" });
};

export const conversionRate = (won: number, total: number): number =>
  total > 0 ? Math.round((won / total) * 1000) / 10 : 0;

export interface ListFilters {
  statuses: LeadStatus[] | null;
  ownerId: number | null;
  source: LeadSource | null;
  from: string | null;
  to: string | null;
  search: string | null;
  followUp: "today" | "overdue" | "upcoming" | "none" | null;
  // Lead Dashboard drill-downs (optional; off when absent):
  //   order  won leads whose sale order is live (not cancelled/deleted/rejected, not draft) / draft / cancelled-deleted-rejected / missing
  //   stuck  open leads with no activity (latest lead_history, else created) for N+ days
  order?: "active" | "draft" | "cancelled" | "none" | null;
  stuck?: number | null;
  page: number;
  limit: number;
}

/** Query string → filters for the list, export and dashboard. */
export const parseListFilters = (query: any = {}): ListFilters => {
  const statusRaw = String(query.status ?? "").trim().toLowerCase();
  let statuses: LeadStatus[] | null = null;
  if (statusRaw && statusRaw !== "all") {
    statuses = Array.from(new Set(statusRaw.split(",").map((s) => s.trim()).filter(Boolean))) as LeadStatus[];
    const bad = statuses.filter((s) => !(LEAD_STATUSES as readonly string[]).includes(s));
    if (bad.length) throw new ServiceError(`Unknown status: ${bad.join(", ")}`, 400, { field: "status" });
  }

  const ownerRaw = query.owner ?? query.ownerId;
  const ownerId = ownerRaw === undefined || ownerRaw === "" || ownerRaw === "all" ? null : parsePositiveId(ownerRaw, "owner");

  const sourceRaw = query.source;
  const source = sourceRaw === "all" ? null : parseSource(sourceRaw);

  const from = query.from ? String(query.from) : null;
  const to = query.to ? String(query.to) : null;
  if (from && !isValidDateString(from)) throw new ServiceError("from must be a date (YYYY-MM-DD)", 400, { field: "from" });
  if (to && !isValidDateString(to)) throw new ServiceError("to must be a date (YYYY-MM-DD)", 400, { field: "to" });
  if (from && to && from > to) throw new ServiceError("from must be on or before to", 400, { field: "from" });

  const search = String(query.search ?? "").trim().slice(0, 100) || null;

  const followUpRaw = String(query.followUp ?? "").trim().toLowerCase();
  // "none" = open leads with no follow-up date set.
  const followUp = (["today", "overdue", "upcoming", "none"].includes(followUpRaw) ? followUpRaw : null) as ListFilters["followUp"];
  if (followUpRaw && !followUp) throw new ServiceError("followUp must be today, overdue, upcoming or none", 400, { field: "followUp" });

  const orderRaw = String(query.order ?? "").trim().toLowerCase();
  const order = (["active", "draft", "cancelled", "none"].includes(orderRaw) ? orderRaw : null) as ListFilters["order"];
  if (orderRaw && !order) throw new ServiceError("order must be active, draft, cancelled or none", 400, { field: "order" });

  const stuckParsed = parseStuckDays(query.stuck);
  if (stuckParsed === "invalid") throw new ServiceError("stuck must be a whole number of days (1–365)", 400, { field: "stuck" });
  const stuck = stuckParsed;

  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(query.limit)) || DEFAULT_PAGE_SIZE));

  return { statuses, ownerId, source, from, to, search, followUp, order, stuck, page, limit };
};

// Fields a lead edit (PATCH) may change. Customer details are edited on the
// client itself, status and owner through their own endpoints.
export const EDITABLE_FIELDS = ["products", "notes", "nextFollowUpDate", "source"];

export const assertOnlyEditableFields = (body: any) => {
  const keys = Object.keys(body && typeof body === "object" ? body : {});
  const refused = keys.filter((k) => !EDITABLE_FIELDS.includes(k));
  if (refused.length) {
    const hint = refused.includes("status")
      ? " Use Change Status."
      : refused.includes("ownerId")
        ? " Use Move Lead."
        : refused.some((k) => k.startsWith("customer"))
          ? " Customer details are edited on the client, not the lead."
          : "";
    throw new ServiceError(`These fields can't be changed here: ${refused.join(", ")}.${hint}`, 400, { fields: refused });
  }
  if (keys.length === 0) throw new ServiceError("Nothing to update");
};
