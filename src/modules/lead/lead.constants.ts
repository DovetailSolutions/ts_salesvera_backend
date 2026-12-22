// Leads (Basic CRM) — fixed values shared by the models, validation and
// service. No imports, so unit tests can load them without a database.

export const LEAD_STATUSES = ["new", "contacted", "interested", "won", "lost"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
// Won can be set by hand (the sale order is then created from the Won lead) or
// by creating the sale order directly. A lead is closed once it has its order.
export const MANUAL_STATUSES: LeadStatus[] = ["new", "contacted", "interested", "won", "lost"];
export const OPEN_STATUSES: LeadStatus[] = ["new", "contacted", "interested"];

export const LEAD_SOURCES = ["walk_in", "referral", "call", "visit", "other", "qr_scan"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];
// qr_scan is set only by the digital card page (modules/digitalCard), never picked by hand.
export const MANUAL_SOURCES: LeadSource[] = ["walk_in", "referral", "call", "visit", "other"];

export type LeadEvent = "CREATED" | "STATUS_CHANGE" | "MOVED" | "UPDATED";
