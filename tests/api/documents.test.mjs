// API integration tests for the Document Collection module — real HTTP
// against a running backend (npm run dev) on a SAFE database with Spaces
// configured. No migration needed: company_documents and the document:*
// permissions are created on boot.
//
// Run:
//   DOC_PASSWORD=... node --test --test-concurrency=1 tests/api/documents.test.mjs
// Env:
//   API_BASE_URL        default http://localhost:4800
//   DOC_PASSWORD        password of the demo accounts (falls back to ST_PASSWORD / LEADS_PASSWORD)
//   DOC_ADMIN_EMAIL     default admin@salesverademo.com
//   DOC_MANAGER_EMAIL   default manager@salesverademo.com
//   DOC_EMPLOYEE_EMAIL  default employee@salesverademo.com
//   DOC_OTHER_ADMIN_EMAIL  optional admin of ANOTHER company (tenant isolation)
//   DOC_TOKENS          optional JSON {"admin","manager","emp","other"?} of ready
//                       access tokens, instead of logging in (local databases
//                       whose passwords you don't know)
//
// Every document is titled "QA-DOC-<run>…" and deleted at the end.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.API_BASE_URL || "http://localhost:4800";
const PASSWORD = process.env.DOC_PASSWORD || process.env.ST_PASSWORD || process.env.LEADS_PASSWORD;
const ADMIN_EMAIL = process.env.DOC_ADMIN_EMAIL || "admin@salesverademo.com";
const MANAGER_EMAIL = process.env.DOC_MANAGER_EMAIL || "manager@salesverademo.com";
const EMPLOYEE_EMAIL = process.env.DOC_EMPLOYEE_EMAIL || "employee@salesverademo.com";
const OTHER_ADMIN_EMAIL = process.env.DOC_OTHER_ADMIN_EMAIL;
const RUN = `QA-DOC-${Date.now().toString(36)}`;
const S = { created: [] };

const call = async (method, path, token, body, { raw = false } = {}) => {
  const isForm = body instanceof FormData;
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(isForm || body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  if (raw) return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json, data: json?.data };
};
const login = async (path, email) => {
  const r = await call("POST", path, null, { email, password: PASSWORD });
  const t = r.data?.accessToken || r.data?.token;
  if (!t) throw new Error(`login ${path} failed for ${email}: ${r.status} ${r.body?.message}`);
  return t;
};
const ok = (r, code = 200) => assert.equal(r.status, code, `${r.status} ${r.body?.message}`);

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const form = (fields, file = { name: "brochure.pdf", type: "application/pdf", bytes: PDF }) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  if (file) fd.append("file", new Blob([file.bytes], { type: file.type }), file.name);
  return fd;
};
const upload = async (token, fields, file, code = 201) => {
  const r = await call("POST", "/admin/documents", token, form({ ...fields, title: `${RUN} ${fields.title ?? "doc"}` }, file));
  if (r.status === 201) S.created.push({ id: r.data.id, token });
  ok(r, code);
  return r;
};

const TOKENS = process.env.DOC_TOKENS ? JSON.parse(process.env.DOC_TOKENS) : null;

before(async () => {
  if (TOKENS) {
    Object.assign(S, { admin: TOKENS.admin, manager: TOKENS.manager, emp: TOKENS.emp, other: TOKENS.other });
    return;
  }
  if (!PASSWORD) throw new Error("DOC_PASSWORD (or DOC_TOKENS) env var is required");
  S.admin = await login("/admin/login", ADMIN_EMAIL);
  S.manager = await login("/admin/login", MANAGER_EMAIL);
  S.emp = await login("/api/login", EMPLOYEE_EMAIL);
  if (OTHER_ADMIN_EMAIL) S.other = await login("/admin/login", OTHER_ADMIN_EMAIL);
});

after(async () => {
  for (const d of S.created) await call("DELETE", `/admin/documents/${d.id}`, S.admin);
});

test("D01 admin uploads a brochure; it lists with its metadata", async () => {
  const r = await upload(S.admin, { title: "Summer brochure", category: "Brochure", description: "For dealers" });
  assert.equal(r.data.category, "brochure");
  assert.equal(r.data.mimeType, "application/pdf");
  assert.equal(r.data.fileName, "brochure.pdf");
  assert.equal(r.data.fileSize, PDF.length);
  assert.equal(r.data.isActive, true);
  assert.match(r.data.fileUrl, /^https?:\/\//);
  S.brochure = r.data;

  const list = await call("GET", `/admin/documents?category=brochure&search=${encodeURIComponent(RUN)}`, S.admin);
  ok(list);
  assert.ok(list.data.documents.some((d) => d.id === S.brochure.id));
});

test("D02 validation: missing file, bad type, bad category", async () => {
  await upload(S.admin, { title: "no file", category: "other" }, null, 400);
  await upload(S.admin, { title: "exe", category: "other" }, { name: "x.exe", type: "application/x-msdownload", bytes: Buffer.from("MZ") }, 400);
  await upload(S.admin, { title: "bad cat", category: "invoice" }, undefined, 400);
});

test("D03 download streams the file with attachment headers (web and app)", async () => {
  const r = await call("GET", `/admin/documents/${S.brochure.id}/download`, S.admin, undefined, { raw: true });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/pdf");
  assert.match(r.headers.get("content-disposition"), /^attachment; filename="brochure\.pdf"/);
  assert.deepEqual(r.buffer, PDF);

  const e = await call("GET", `/api/documents/${S.brochure.id}/download`, S.emp, undefined, { raw: true });
  assert.equal(e.status, 200);
  assert.deepEqual(e.buffer, PDF);
});

test("D04 employee can view but never upload, edit or delete", async () => {
  ok(await call("GET", "/api/documents", S.emp));
  ok(await call("GET", `/api/documents/${S.brochure.id}`, S.emp));
  const up = await call("POST", "/api/documents", S.emp, form({ title: `${RUN} emp`, category: "other" }));
  assert.equal(up.status, 403);
  assert.equal((await call("PATCH", `/api/documents/${S.brochure.id}`, S.emp, { title: "x" })).status, 403);
  assert.equal((await call("DELETE", `/api/documents/${S.brochure.id}`, S.emp)).status, 403);
});

test("D05 inactive documents are hidden from employees", async () => {
  ok(await call("PATCH", `/admin/documents/${S.brochure.id}`, S.admin, { isActive: false }));
  const list = await call("GET", `/api/documents?activeOnly=false&search=${encodeURIComponent(RUN)}`, S.emp);
  ok(list);
  assert.ok(!list.data.documents.some((d) => d.id === S.brochure.id));
  assert.equal((await call("GET", `/api/documents/${S.brochure.id}`, S.emp)).status, 404);
  assert.equal((await call("GET", `/api/documents/${S.brochure.id}/download`, S.emp, undefined, { raw: true })).status, 404);
  // Admin still sees it.
  ok(await call("GET", `/admin/documents/${S.brochure.id}`, S.admin));
  ok(await call("PATCH", `/admin/documents/${S.brochure.id}`, S.admin, { isActive: true }));
});

test("D06 PATCH: edit metadata, replace the file, refuse unknown fields", async () => {
  const r = await call("PATCH", `/admin/documents/${S.brochure.id}`, S.admin, { title: `${RUN} Renamed`, category: "price_list" });
  ok(r);
  assert.equal(r.data.category, "price_list");
  assert.equal((await call("PATCH", `/admin/documents/${S.brochure.id}`, S.admin, { fileKey: "x" })).status, 400);

  const txt = { name: "notes.txt", type: "text/plain", bytes: Buffer.from("hello") };
  const fd = form({}, txt);
  const rep = await call("PATCH", `/admin/documents/${S.brochure.id}`, S.admin, fd);
  ok(rep);
  assert.equal(rep.data.fileName, "notes.txt");
  assert.equal(rep.data.mimeType, "text/plain");
  assert.notEqual(rep.data.fileUrl, S.brochure.fileUrl);
  // The replaced object is gone from Spaces.
  const old = await fetch(S.brochure.fileUrl);
  assert.ok(old.status >= 400, `old file should be deleted, got ${old.status}`);
});

test("D07 manager uploads and manages own documents only", async () => {
  const mine = await upload(S.manager, { title: "Manager price list", category: "price_list" });
  assert.equal(mine.data.canEdit, true);
  ok(await call("PATCH", `/admin/documents/${mine.data.id}`, S.manager, { description: "updated" }));
  assert.equal((await call("PATCH", `/admin/documents/${S.brochure.id}`, S.manager, { title: "hijack" })).status, 403);
  assert.equal((await call("DELETE", `/admin/documents/${S.brochure.id}`, S.manager)).status, 403);
  ok(await call("DELETE", `/admin/documents/${mine.data.id}`, S.manager));
  S.created = S.created.filter((d) => d.id !== mine.data.id);
  assert.equal((await call("GET", `/admin/documents/${mine.data.id}`, S.admin)).status, 404);
});

test("D08 tenant isolation: another company cannot see or touch the document", { skip: !(TOKENS?.other || OTHER_ADMIN_EMAIL) && "set DOC_OTHER_ADMIN_EMAIL" }, async () => {
  const list = await call("GET", `/admin/documents?search=${encodeURIComponent(RUN)}`, S.other);
  ok(list);
  assert.equal(list.data.documents.length, 0);
  assert.equal((await call("GET", `/admin/documents/${S.brochure.id}`, S.other)).status, 404);
  assert.equal((await call("GET", `/admin/documents/${S.brochure.id}/download`, S.other, undefined, { raw: true })).status, 404);
  assert.equal((await call("PATCH", `/admin/documents/${S.brochure.id}`, S.other, { title: "x" })).status, 404);
  assert.equal((await call("DELETE", `/admin/documents/${S.brochure.id}`, S.other)).status, 404);
});

test("D09 unauthenticated calls are refused", async () => {
  assert.equal((await call("GET", "/admin/documents")).status, 401);
});

test("D10 delete removes the record and the file", async () => {
  const r = await upload(S.admin, { title: "to delete", category: "other" });
  ok(await call("DELETE", `/admin/documents/${r.data.id}`, S.admin));
  S.created = S.created.filter((d) => d.id !== r.data.id);
  assert.equal((await call("GET", `/admin/documents/${r.data.id}`, S.admin)).status, 404);
  const gone = await fetch(r.data.fileUrl);
  assert.ok(gone.status >= 400);
});
