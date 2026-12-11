// ============================================================
// India time for API responses.
//
// Timestamps go out as UTC ISO strings ("2026-12-10T12:08:47Z"). A client
// that prints that string (or parses it without converting to the phone's
// local zone) shows 12:08 instead of 5:38 PM. Next to each timestamp we also
// send "<field>IST" — ready to display, always India time — and
// "<field>Local" — the same instant written with the +05:30 offset.
// The original fields are unchanged, so existing clients keep working.
// ============================================================

const DISPLAY = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});

/** "10 Dec 2026, 05:38 PM" in India time (null for empty / invalid). */
export const formatISTDisplay = (value: unknown): string | null => {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  return DISPLAY.format(d).replace(/\b(am|pm)\b/, (m) => m.toUpperCase());
};

/** "2026-12-10T17:38:47.096+05:30" — the same instant with the India offset. */
export const toISTOffsetString = (value: unknown): string | null => {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 23) + "+05:30";
};

const TIME_KEYS = new Set(["createdAt", "scheduledAt", "expiresAt", "readAt", "publishedAt", "cancelledAt", "sentAt"]);

/**
 * Returns a copy of data (Sequelize instances, arrays, nested objects) where
 * every timestamp field in TIME_KEYS also has <key>IST and <key>Local.
 */
export const withISTTimes = (data: any): any => {
  if (Array.isArray(data)) return data.map(withISTTimes);
  if (!data || typeof data !== "object" || data instanceof Date || Buffer.isBuffer(data)) return data;
  const plain = typeof data.toJSON === "function" ? data.toJSON() : data;
  if (!plain || typeof plain !== "object" || Array.isArray(plain)) return withISTTimes(plain);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(plain)) {
    out[k] = v && typeof v === "object" && !(v instanceof Date) ? withISTTimes(v) : v;
    if (TIME_KEYS.has(k) && v) {
      out[`${k}IST`] = formatISTDisplay(v);
      out[`${k}Local`] = toISTOffsetString(v);
    }
  }
  return out;
};
