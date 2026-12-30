import { ServiceError } from "../shared/serviceError";
import { parseDob, isBirthdayOn, anniversaryYearsOn } from "../birthday/birthday.utils";

// ============================================================
// Team calendar — pure rules (no database). See teamCalendar.service.ts.
// ============================================================

export const MAX_RANGE_DAYS = 62;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IST_MS = 5.5 * 60 * 60 * 1000;

export const addDays = (ymd: string, n: number) =>
  new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** "YYYY-MM-DD" (IST day) → the UTC instant it starts. */
export const istStart = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) - IST_MS);

/** The IST day of an instant, or of a "YYYY-MM-DD…" string as written. */
export const istDay = (v: unknown): string | null => {
  if (v == null || v === "") return null;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const t = new Date(v as any).getTime();
  return Number.isFinite(t) ? new Date(t + IST_MS).toISOString().slice(0, 10) : null;
};

/** from / to as YYYY-MM-DD; default: the month of `today`. At most MAX_RANGE_DAYS days. */
export const resolveRange = (fromInput: unknown, toInput: unknown, today: string) => {
  const monthStart = `${today.slice(0, 8)}01`;
  const monthEnd = addDays(`${addDays(monthStart, 40).slice(0, 8)}01`, -1);
  const from = typeof fromInput === "string" && fromInput ? fromInput : monthStart;
  const to = typeof toInput === "string" && toInput ? toInput : monthEnd;
  for (const d of [from, to]) {
    if (!DATE_RE.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) {
      throw new ServiceError(`Invalid date "${d}", expected YYYY-MM-DD`, 400, { field: d === from ? "from" : "to" });
    }
  }
  if (from > to) throw new ServiceError("From date must be on or before To date", 400, { field: "from" });
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (days > MAX_RANGE_DAYS) throw new ServiceError(`Pick at most ${MAX_RANGE_DAYS} days`, 400, { field: "to" });
  return { from, to, days, startAt: istStart(from), endBefore: istStart(addDays(to, 1)) };
};

/**
 * Birthdays and work anniversaries that fall in [from, to]. Never exposes
 * the birth year or age — only the day. 29 February → 28 February in other
 * years (same rule as the birthday announcements).
 */
export const celebrationsInRange = (
  people: { id: number; name: string; dob?: unknown; joinedOn?: unknown }[],
  from: string,
  to: string,
  today: string
) => {
  const out: { userId: number; name: string; date: string; kind: "birthday" | "anniversary"; years: number | null }[] = [];
  const dayList: string[] = [];
  for (let d = from; d <= to && dayList.length <= MAX_RANGE_DAYS; d = addDays(d, 1)) dayList.push(d);
  for (const p of people) {
    const dob = parseDob(typeof p.dob === "string" ? p.dob : null, today);
    const joined = parseDob(typeof p.joinedOn === "string" ? p.joinedOn.slice(0, 10) : p.joinedOn ? istDay(p.joinedOn) : null);
    for (const d of dayList) {
      if (dob && isBirthdayOn(dob, d)) out.push({ userId: p.id, name: p.name, date: d, kind: "birthday", years: null });
      const years = joined ? anniversaryYearsOn(joined, d) : null;
      if (years) out.push({ userId: p.id, name: p.name, date: d, kind: "anniversary", years });
    }
  }
  return out;
};

/** A leave request overlapping [from, to]: its days clipped to the range. */
export const clipToRange = (start: string, end: string, from: string, to: string) => ({
  start: start < from ? from : start,
  end: end > to ? to : end,
});

/**
 * Holidays are saved one row per branch; show each holiday once a day, with
 * the branches it applies to (none listed = company-wide).
 */
export const mergeHolidays = (
  rows: { id: number; holidayDate: unknown; holidayName?: string | null; holidayType?: string | null; branchId?: number | null }[],
  branchName: (id: number) => string | null
) => {
  const out = new Map<string, { id: number; date: string; name: string; type: string | null; branches: string[]; companyWide: boolean }>();
  for (const h of rows) {
    const date = String(h.holidayDate).slice(0, 10);
    const name = String(h.holidayName || "Holiday").trim();
    const key = `${date}|${name.toLowerCase()}`;
    const entry = out.get(key) ?? { id: h.id, date, name, type: h.holidayType ?? null, branches: [], companyWide: false };
    if (h.branchId == null) entry.companyWide = true;
    else {
      const b = branchName(Number(h.branchId));
      if (b && !entry.branches.includes(b)) entry.branches.push(b);
    }
    out.set(key, entry);
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
};
