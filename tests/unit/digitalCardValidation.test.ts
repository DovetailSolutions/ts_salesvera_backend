// Unit tests for the digital business card's input rules (no database, no server).
// Run: npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseSocial, parseCardUpdate, parseVisitorContact, isHoneypotFilled, buildVCard, escapeHtml, newCardCode, isCardCode,
} from "../../src/modules/digitalCard/digitalCard.validation";
import { parseSource, SOURCE_LABELS } from "../../src/modules/lead/lead.validation";
import { MANUAL_SOURCES } from "../../src/modules/lead/lead.constants";

const throwsStatus = (fn: () => unknown, status: number, re?: RegExp) =>
  assert.throws(fn, (e: any) => {
    assert.equal(e.name, "ServiceError");
    assert.equal(e.status, status);
    if (re) assert.match(e.message, re);
    return true;
  });

test("website: scheme added when missing, full URLs kept", () => {
  assert.equal(parseSocial("website", "acme.in"), "https://acme.in/");
  assert.equal(parseSocial("website", "http://acme.in/about"), "http://acme.in/about");
  assert.equal(parseSocial("website", "https://www.acme.in"), "https://www.acme.in/");
});

test("website: blank → null; bad scheme or junk → 400", () => {
  assert.equal(parseSocial("website", ""), null);
  assert.equal(parseSocial("website", "   "), null);
  assert.equal(parseSocial("website", null), null);
  throwsStatus(() => parseSocial("website", "javascript:alert(1)"), 400);
  throwsStatus(() => parseSocial("website", "ftp://acme.in"), 400);
  throwsStatus(() => parseSocial("website", "localhost"), 400);
  throwsStatus(() => parseSocial("website", "https://user:pw@acme.in"), 400);
  throwsStatus(() => parseSocial("website", `https://acme.in/${"a".repeat(300)}`), 400, /too long/);
  throwsStatus(() => parseSocial("website", 42 as any), 400);
});

test("card update: only known fields, validated", () => {
  assert.deepEqual(parseCardUpdate({ enabled: false, jobTitle: "  Sales   Lead ", bio: "" }), { enabled: false, jobTitle: "Sales Lead", bio: null });
  assert.deepEqual(parseCardUpdate({ showPhone: "false", website: "acme.in" }), { showPhone: false, website: "https://acme.in/" });
  for (const gone of ["linkedin", "instagram", "facebook", "twitter"]) throwsStatus(() => parseCardUpdate({ [gone]: "x" }), 400, /can't be changed/);
  throwsStatus(() => parseCardUpdate({ code: "abc" }), 400, /code/);
  throwsStatus(() => parseCardUpdate({ userId: 5 }), 400);
  throwsStatus(() => parseCardUpdate({}), 400, /Nothing/);
  throwsStatus(() => parseCardUpdate({ enabled: "maybe" }), 400);
  throwsStatus(() => parseCardUpdate({ jobTitle: "x".repeat(101) }), 400, /too long/);
});

test("visitor contact: name plus mobile or email", () => {
  assert.deepEqual(parseVisitorContact({ name: " Ravi  Kumar ", mobile: "+91 98765-43210" }), {
    name: "Ravi Kumar", mobile: "9876543210", email: null, companyName: null, message: null,
  });
  assert.deepEqual(parseVisitorContact({ name: "Ravi", email: "Ravi@Acme.IN", companyName: "Acme", message: " Call me " }), {
    name: "Ravi", mobile: null, email: "ravi@acme.in", companyName: "Acme", message: "Call me",
  });
  throwsStatus(() => parseVisitorContact({ name: "Ravi" }), 400, /mobile number or email/);
  throwsStatus(() => parseVisitorContact({ mobile: "9876543210" }), 400, /name/);
  throwsStatus(() => parseVisitorContact({ name: "Ravi", mobile: "12345" }), 400, /10-digit/);
  throwsStatus(() => parseVisitorContact({ name: "Ravi", email: "nope" }), 400, /email/);
  throwsStatus(() => parseVisitorContact({ name: "Ravi", email: "a@b.co", message: "x".repeat(501) }), 400, /too long/);
});

test("visitor contact: every field error is returned", () => {
  assert.throws(() => parseVisitorContact({ mobile: "1", email: "bad" }), (e: any) => {
    assert.deepEqual(Object.keys(e.meta.errors).sort(), ["email", "mobile", "name"]);
    return true;
  });
});

test("honeypot", () => {
  assert.equal(isHoneypotFilled({ fax_number: "" }), false);
  assert.equal(isHoneypotFilled({}), false);
  assert.equal(isHoneypotFilled({ fax_number: "123" }), true);
});

test("vCard: escaped, CRLF, has the essentials", () => {
  const v = buildVCard({
    firstName: "Asha", lastName: "Rao", organization: "Acme, Inc; India", title: "Sales Manager",
    phone: "+91 98765 43210", email: "asha@acme.in", urls: ["https://acme.in/"], cardUrl: "https://api.x.com/card/abc",
  });
  assert.ok(v.startsWith("BEGIN:VCARD\r\nVERSION:3.0\r\n"));
  assert.ok(v.endsWith("END:VCARD\r\n"));
  assert.match(v, /\r\nN:Rao;Asha;;;\r\n/);
  assert.match(v, /\r\nFN:Asha Rao\r\n/);
  assert.match(v, /\r\nORG:Acme\\, Inc\\; India\r\n/);
  assert.match(v, /\r\nTEL;TYPE=CELL:\+919876543210\r\n/);
  assert.match(v, /\r\nURL:https:\/\/acme\.in\/\r\n/);
  assert.match(v, /\r\nURL;TYPE=Card:https:\/\/api\.x\.com\/card\/abc\r\n/);
});

test("html escaping", () => {
  assert.equal(escapeHtml(`<script>"x" & 'y'</script>`), "&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;");
  assert.equal(escapeHtml(null), "");
});

test("card codes: random, URL-safe, validated", () => {
  const a = newCardCode();
  const b = newCardCode();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{12}$/);
  assert.equal(isCardCode(a), true);
  assert.equal(isCardCode("../etc"), false);
  assert.equal(isCardCode("short"), false);
  assert.equal(isCardCode(undefined), false);
});

test("lead source qr_scan: filterable and labelled, but not offered for manual leads", () => {
  assert.equal(parseSource("qr_scan"), "qr_scan");
  assert.equal(parseSource("QR scan"), "qr_scan");
  assert.equal(SOURCE_LABELS.qr_scan, "QR scan");
  assert.equal(MANUAL_SOURCES.includes("qr_scan" as any), false);
});
