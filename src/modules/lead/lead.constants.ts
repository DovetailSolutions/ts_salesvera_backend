// Leads (Basic CRM) — fixed values shared by the models, validation and
// service. No imports, so unit tests can load them without a database.

export const LEAD_STATUSES = ["new", "contacted", "interested", "won", "lost"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
// Won is only ever set by creating a sale order from the lead.
export const MANUAL_STATUSES: LeadStatus[] = ["new", "contacted", "interested", "lost"];
export const OPEN_STATUSES: LeadStatus[] = ["new", "contacted", "interested"];

export const LEAD_SOURCES = ["walk_in", "referral", "call", "visit", "other"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];

export type LeadEvent = "CREATED" | "STATUS_CHANGE" | "MOVED" | "UPDATED";
