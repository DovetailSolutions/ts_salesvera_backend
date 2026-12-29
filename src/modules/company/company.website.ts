/**
 * Website as people type it → a clean link, or null if it isn't one.
 * "WWW.GOOGLE.COM" → "https://www.google.com", "google.com/About" →
 * "https://google.com/About" (the domain is lowercased; the path keeps its case),
 * "http://x.in" stays http. Empty → "". "abc" or "hello world" → null (invalid).
 */
export const normalizeWebsite = (value: unknown): string | null => {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (/\s/.test(raw)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u: URL;
  try { u = new URL(withScheme); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null; // "mailto:a@b.com" is not a website
  const host = u.hostname; // already lowercase
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || !/[a-z]{2,}$/.test(host)) return null;
  const rest = `${u.pathname === "/" ? "" : u.pathname}${u.search}${u.hash}`;
  return `${u.protocol}//${u.host}${rest}`;
};
