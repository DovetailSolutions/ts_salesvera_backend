import { ServiceError } from "../shared/serviceError";

// ============================================================
// Document Collection — input rules. Pure functions (no DB, no HTTP), so
// they are unit-tested directly in tests/unit/documentValidation.test.ts.
// ============================================================

export const DOCUMENT_CATEGORIES = ["brochure", "price_list", "catalog", "policy", "presentation", "other"] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<DocumentCategory, string> = {
  brochure: "Brochure",
  price_list: "Price List",
  catalog: "Catalog",
  policy: "Policy",
  presentation: "Presentation",
  other: "Other",
};

export const MAX_FILE_MB = 25;
export const MAX_TITLE = 200;
export const MAX_DESCRIPTION = 2000;

// Extension → canonical MIME type. The extension decides what a file is:
// browsers and mobile pickers often send application/octet-stream (or a
// vendor-specific variant) for Office files, so the client's MIME type alone
// is not trusted.
export const EXTENSION_MIME: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  csv: "text/csv",
  txt: "text/plain",
};

/** MIME types the upload middleware lets through (checked again per extension below). */
export const ALLOWED_UPLOAD_MIME_TYPES = Array.from(
  new Set([
    ...Object.values(EXTENSION_MIME),
    "image/jpg",
    "application/csv",
    "application/vnd.ms-excel.sheet.macroenabled.12",
    "text/comma-separated-values",
    "application/octet-stream",
  ])
);

const bad = (message: string) => new ServiceError(message, 400);

export const fileExtension = (name: unknown): string => {
  const n = String(name ?? "").trim().toLowerCase();
  const dot = n.lastIndexOf(".");
  return dot > 0 && dot < n.length - 1 ? n.slice(dot + 1) : "";
};

/**
 * The stored MIME type of an uploaded file, or a 400 if the file is not one
 * of the allowed kinds. Decided by extension; the client's MIME type must be
 * either a known allowed type or a generic octet-stream.
 */
export const resolveFileMimeType = (originalName: unknown, clientMime: unknown): string => {
  const ext = fileExtension(originalName);
  const canonical = EXTENSION_MIME[ext];
  const mime = String(clientMime ?? "").toLowerCase();
  if (!canonical || (mime && !ALLOWED_UPLOAD_MIME_TYPES.includes(mime))) {
    throw bad("Only PDF, Word, Excel, PowerPoint, image (PNG/JPG/WEBP), CSV or TXT files can be uploaded");
  }
  return canonical;
};

export const assertFileSize = (size: unknown) => {
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) throw bad("The file is empty");
  if (n > MAX_FILE_MB * 1024 * 1024) throw bad(`The file must be ${MAX_FILE_MB} MB or smaller`);
  return n;
};

export const parseTitle = (value: unknown, required = true): string | undefined => {
  if (value === undefined || value === null) {
    if (required) throw bad("Title is required");
    return undefined;
  }
  const t = String(value).trim().replace(/\s+/g, " ");
  if (!t) throw bad("Title is required");
  if (t.length > MAX_TITLE) throw bad(`Title must be ${MAX_TITLE} characters or fewer`);
  return t;
};

export const parseDescription = (value: unknown): string | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const d = String(value).trim();
  if (!d) return null;
  if (d.length > MAX_DESCRIPTION) throw bad(`Description must be ${MAX_DESCRIPTION} characters or fewer`);
  return d;
};

/** "Price List", "price-list", "PRICE_LIST" → "price_list". */
export const parseCategory = (value: unknown, required = true): DocumentCategory | undefined => {
  if (value === undefined || value === null || String(value).trim() === "") {
    if (required) throw bad("Category is required");
    return undefined;
  }
  const key = String(value).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!(DOCUMENT_CATEGORIES as readonly string[]).includes(key)) {
    throw bad(`Category must be one of: ${DOCUMENT_CATEGORIES.map((c) => CATEGORY_LABELS[c]).join(", ")}`);
  }
  return key as DocumentCategory;
};

/** Booleans arrive as strings in multipart forms. */
export const parseBoolean = (value: unknown, field: string): boolean | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  const v = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(v)) return true;
  if (["false", "0", "no", "off"].includes(v)) return false;
  throw bad(`${field} must be true or false`);
};

export const parseDocumentId = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ServiceError("Document not found", 404);
  return n;
};

export interface DocumentListFilters {
  category?: DocumentCategory;
  search?: string;
  activeOnly: boolean;
  page: number;
  limit: number;
}

export const parseListFilters = (query: any, forceActiveOnly: boolean): DocumentListFilters => {
  const q = query ?? {};
  const category = q.category && String(q.category).toLowerCase() !== "all" ? parseCategory(q.category, false) : undefined;
  const search = q.search ? String(q.search).trim().slice(0, 100) || undefined : undefined;
  const activeOnly = forceActiveOnly ? true : parseBoolean(q.activeOnly, "activeOnly") ?? false;
  const page = Math.max(1, Math.floor(Number(q.page) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(q.limit) || 100)));
  return { category, search, activeOnly, page, limit };
};

/** Only these fields can be changed through PATCH. */
export const EDITABLE_FIELDS = ["title", "description", "category", "isActive", "notify"] as const;

export const assertOnlyEditableFields = (body: Record<string, unknown>) => {
  const unknown = Object.keys(body ?? {}).filter((k) => !(EDITABLE_FIELDS as readonly string[]).includes(k));
  if (unknown.length) throw bad(`These fields cannot be changed: ${unknown.join(", ")}`);
};

/** A filename safe for a Content-Disposition header (ASCII fallback + RFC 5987 UTF-8). */
export const contentDisposition = (fileName: string, inline = false): string => {
  const name = String(fileName || "document").replace(/[\r\n"\\/]/g, "_").trim() || "document";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

/** Roles that may upload / edit / delete documents, whatever their permissions. */
export const MANAGING_ROLES = ["user", "admin", "super_admin", "manager"];
export const canManageDocuments = (role: string) => MANAGING_ROLES.includes(role);

/**
 * Admin-level callers manage every document of the company; a manager only
 * the ones they uploaded themself (same rule as sales targets).
 */
export const canChangeDocument = (caller: { userId: number; role: string }, doc: { uploadedBy: number | null }) => {
  if (!canManageDocuments(caller.role)) return false;
  if (caller.role === "manager") return Number(doc.uploadedBy) === Number(caller.userId);
  return true;
};
