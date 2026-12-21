import { PublicCard } from "./digitalCard.service";
import { escapeHtml as e, SocialField } from "./digitalCard.validation";

// ============================================================
// HTML for the public card page (/card/<code>). No JavaScript: the contact
// form is a plain POST, so it works in any phone browser and under a strict
// CSP (one nonce'd <style> block, images over https).
// ============================================================

const ICON_TEXT: Record<SocialField, string> = {
  website: "www",
};

const STYLE = `
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#eef2f9;color:#0f172a;-webkit-font-smoothing:antialiased}
.wrap{max-width:460px;margin:0 auto;padding:20px 16px 40px}
.card{background:#fff;border-radius:22px;box-shadow:0 10px 30px rgba(15,23,42,.08);overflow:hidden;margin-bottom:16px}
.hero{background:linear-gradient(135deg,#024ad8,#2563eb 60%,#38bdf8);height:96px}
.head{padding:0 20px 20px;text-align:center;margin-top:-52px}
.avatar{width:104px;height:104px;border-radius:50%;border:4px solid #fff;object-fit:cover;background:#dbeafe;display:inline-flex;align-items:center;justify-content:center;font-size:36px;font-weight:700;color:#024ad8}
h1{font-size:22px;margin:10px 0 2px}
.title{color:#475569;font-size:15px;margin:0}
.company{color:#024ad8;font-weight:600;font-size:14px;margin:4px 0 0}
.bio{color:#334155;font-size:14px;line-height:1.5;margin:14px 0 0;white-space:pre-line}
.actions{display:grid;gap:10px;padding:0 20px 20px}
.btn{display:block;text-align:center;text-decoration:none;font-weight:600;font-size:15px;padding:13px 16px;border-radius:14px;border:0;cursor:pointer;width:100%;font-family:inherit}
.primary{background:#024ad8;color:#fff}
.ghost{background:#eff6ff;color:#024ad8}
.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.section{padding:18px 20px}
.section h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#64748b;margin:0 0 12px}
.link{display:flex;align-items:center;gap:12px;padding:11px 0;border-top:1px solid #f1f5f9;text-decoration:none;color:#0f172a;font-weight:600;font-size:15px}
.link:first-of-type{border-top:0}
.ico{width:36px;height:36px;border-radius:10px;background:#eff6ff;color:#024ad8;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:800}
.arrow{margin-left:auto;color:#94a3b8}
label{display:block;font-size:13px;font-weight:600;color:#334155;margin:12px 0 6px}
input,textarea{width:100%;font:inherit;font-size:16px;padding:12px 14px;border:1px solid #cbd5e1;border-radius:12px;background:#fff;color:#0f172a}
input:focus,textarea:focus{outline:2px solid #93c5fd;border-color:#024ad8}
textarea{min-height:84px;resize:vertical}
.hint{font-size:12px;color:#64748b;margin:12px 0 14px}
.err{background:#fef2f2;color:#b91c1c;border-radius:12px;padding:10px 12px;font-size:14px;margin-bottom:4px}
.ferr{color:#b91c1c;font-size:12px;margin-top:4px}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
.ok{text-align:center;padding:28px 20px}
.ok .tick{width:64px;height:64px;border-radius:50%;background:#dcfce7;color:#16a34a;font-size:34px;display:inline-flex;align-items:center;justify-content:center}
.foot{text-align:center;font-size:12px;color:#94a3b8}
`;

const layout = (nonce: string, title: string, body: string, description = "") => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${e(title)}</title>
${description ? `<meta name="description" content="${e(description)}">` : ""}
<style nonce="${e(nonce)}">${STYLE}</style>
</head>
<body><div class="wrap">${body}<p class="foot">Digital card by Salesvera</p></div></body>
</html>`;

const initials = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";

const telHref = (phone: string) => {
  const d = phone.replace(/[^\d+]/g, "");
  return d.startsWith("+") ? d : d.length === 10 ? `+91${d}` : `+${d}`;
};

export interface FormState {
  values?: Record<string, string>;
  errors?: Record<string, string>;
  message?: string;
}

const profileBlock = (p: PublicCard, code: string) => `
<div class="card">
  <div class="hero"></div>
  <div class="head">
    ${p.photo && /^https:\/\//i.test(p.photo)
      ? `<img class="avatar" src="${e(p.photo)}" alt="${e(p.name)}">`
      : `<span class="avatar">${e(initials(p.name))}</span>`}
    <h1>${e(p.name)}</h1>
    ${p.jobTitle ? `<p class="title">${e(p.jobTitle)}</p>` : ""}
    ${p.companyName ? `<p class="company">${e(p.companyName)}</p>` : ""}
    ${p.bio ? `<p class="bio">${e(p.bio)}</p>` : ""}
  </div>
  <div class="actions">
    <a class="btn primary" href="/card/${e(code)}/vcard">Save contact</a>
    ${p.phone || p.email ? `<div class="row">
      ${p.phone ? `<a class="btn ghost" href="tel:${e(telHref(p.phone))}">Call</a>` : ""}
      ${p.email ? `<a class="btn ghost" href="mailto:${e(p.email)}">Email</a>` : ""}
    </div>` : ""}
  </div>
</div>
${p.links.length ? `<div class="card section">
  <h2>Website</h2>
  ${p.links.map((l) => `<a class="link" href="${e(l.url)}" target="_blank" rel="noopener noreferrer nofollow">
    <span class="ico">${ICON_TEXT[l.type]}</span>${e(l.label)}<span class="arrow">›</span></a>`).join("")}
</div>` : ""}`;

const field = (name: string, label: string, s: FormState, attrs: string) => `
  <label for="${name}">${label}</label>
  <input id="${name}" name="${name}" value="${e(s.values?.[name] ?? "")}" ${attrs}>
  ${s.errors?.[name] ? `<div class="ferr">${e(s.errors[name])}</div>` : ""}`;

export const renderCardPage = (nonce: string, p: PublicCard, state: FormState = {}) => {
  const code = p.card.code;
  const first = p.firstName || p.name;
  const form = `
<div class="card section" id="share">
  <h2>Share your contact with ${e(first)}</h2>
  ${state.message ? `<div class="err">${e(state.message)}</div>` : ""}
  <form method="post" action="/card/${e(code)}/contact#share">
    ${field("name", "Your name *", state, `autocomplete="name" maxlength="100" required`)}
    ${field("mobile", "Mobile number", state, `type="tel" inputmode="tel" autocomplete="tel" maxlength="20" placeholder="10-digit mobile"`)}
    ${field("email", "Email", state, `type="email" autocomplete="email" maxlength="255"`)}
    ${field("companyName", "Company", state, `autocomplete="organization" maxlength="150"`)}
    <label for="message">Message</label>
    <textarea id="message" name="message" maxlength="500">${e(state.values?.message ?? "")}</textarea>
    ${state.errors?.message ? `<div class="ferr">${e(state.errors.message)}</div>` : ""}
    <div class="hp" aria-hidden="true"><label for="fax_number">Leave empty</label><input id="fax_number" name="fax_number" tabindex="-1" autocomplete="off"></div>
    <p class="hint">Mobile number or email is required. ${e(first)} will receive your details and may contact you.</p>
    <button class="btn primary" type="submit">Share my contact</button>
  </form>
</div>`;
  return layout(
    nonce,
    `${p.name}${p.companyName ? ` · ${p.companyName}` : ""}`,
    profileBlock(p, code) + form,
    [p.jobTitle, p.companyName].filter(Boolean).join(" at ")
  );
};

export const renderThanksPage = (nonce: string, p: PublicCard) => {
  const first = p.firstName || p.name;
  return layout(
    nonce,
    `Thank you · ${p.name}`,
    `<div class="card ok">
      <div class="tick">✓</div>
      <h1>Thank you!</h1>
      <p class="title">Your contact has been shared with ${e(first)}. They'll get in touch soon.</p>
    </div>` + profileBlock(p, p.card.code)
  );
};

export const renderUnavailablePage = (nonce: string) =>
  layout(
    nonce,
    "Card not available",
    `<div class="card ok">
      <h1>This card isn't available</h1>
      <p class="title">The link may be old, or the card has been switched off. Ask the person for their latest QR code.</p>
    </div>`
  );
