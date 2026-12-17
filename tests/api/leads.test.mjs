// API integration tests for the Leads (Basic CRM) module — real HTTP against a
// running backend (npm run dev) on a SAFE database with migrations 0063/0064.
//
// Run:
//   LEADS_PASSWORD=... node --test --test-concurrency=1 tests/api/leads.test.mjs
// Env:
//   API_BASE_URL          default http://localhost:4800
//   LEADS_PASSWORD        password of the three demo accounts (required, never hard-coded)
//   LEADS_ADMIN_EMAIL     default admin@salesverademo.com
//   LEADS_MANAGER_EMAIL   default manager@salesverademo.com
//   LEADS_EMPLOYEE_EMAIL  default employee@salesverademo.com
//
// The tests create leads / one client / sale orders in the demo company and
// switch Leads on for a few demo employees. They never change passwords.
// Test ids (A1…M5) match docs/leads-test-cases.md.
import { test, before } from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.API_BASE_URL || "http://localhost:4800";
const PASSWORD = process.env.LEADS_PASSWORD;
const ADMIN_EMAIL = process.env.LEADS_ADMIN_EMAIL || "admin@salesverademo.com";
const MANAGER_EMAIL = process.env.LEADS_MANAGER_EMAIL || "manager@salesverademo.com";
const EMPLOYEE_EMAIL = process.env.LEADS_EMPLOYEE_EMAIL || "employee@salesverademo.com";

const call = async (method, path, token, body, { raw = false } = {}) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (raw) return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json, data: json?.data };
};

const webLogin = async (email) => {
  const r = await call("POST", "/admin/login", null, { email, password: PASSWORD });
  const t = r.data?.accessToken || r.data?.token;
  if (!t) throw new Error(`web login failed for ${email}: ${r.status} ${r.body?.message}`);
  return t;
};
const appLogin = async (email) => {
  // No deviceToken → no device row is created for the test session.
  const r = await call("POST", "/api/login", null, { email, password: PASSWORD });
  const t = r.data?.accessToken || r.data?.token;
  if (!t) throw new Error(`app login failed for ${email}: ${r.status} ${r.body?.message}`);
  return t;
};

const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const daysFromToday = (n) => new Date(Date.now() + 5.5 * 3600000 + n * 86400000).toISOString().slice(0, 10);
const uniq = Date.now().toString(36);

const S = {}; // shared state across the ordered tests

before(async () => {
  if (!PASSWORD) throw new Error("LEADS_PASSWORD env var is required");
  S.admin = await webLogin(ADMIN_EMAIL);
  S.manager = await webLogin(MANAGER_EMAIL);
  S.managerApp = await appLogin(MANAGER_EMAIL);
  S.emp = await appLogin(EMPLOYEE_EMAIL);
  S.empWeb = await webLogin(EMPLOYEE_EMAIL);

  // Who is who in the demo company (from the admin's module list).
  const all = await call("GET", "/api/leads/modules/employees?limit=200", S.admin);
  assert.equal(all.status, 200, `module list: ${all.body?.message}`);
  const people = all.data.items;
  const neha = people.find((p) => p.email?.toLowerCase() === EMPLOYEE_EMAIL);
  assert.ok(neha, "demo employee not found in the admin's company");
  S.nehaId = neha.id;
  S.managerName = neha.manager?.name;
  // Another employee of the same manager (team) and one of a different manager (other team).
  S.teamMate = people.find((p) => p.id !== neha.id && p.manager?.id === neha.manager?.id && p.status === "active");
  S.otherTeam = people.find((p) => p.manager && p.manager.id !== neha.manager?.id && p.status === "active");
  S.disabledEmp = people.find((p) => ![neha.id, S.teamMate?.id, S.otherTeam?.id].includes(p.id) && p.status === "active");
  assert.ok(S.teamMate && S.otherTeam && S.disabledEmp, "need a team-mate, an other-team employee and a spare employee");
  const prof = await call("GET", "/admin/getprofile", S.manager);
  S.managerId = prof.data?.user?.id;
});

// ── A. Authentication & roles ─────────────────────────────────────────────
test("A1-A3 demo admin, manager and employee log in (web + app)", () => {
  assert.ok(S.admin && S.manager && S.managerApp && S.emp && S.empWeb);
});

test("A4 invalid credentials are refused", async () => {
  const r = await call("POST", "/api/login", null, { email: EMPLOYEE_EMAIL, password: "wrong-password-" + uniq });
  assert.equal(r.status, 400);
  assert.equal(r.data?.accessToken, undefined);
});

test("A5 missing JWT → 401 on every Leads API", async () => {
  for (const p of ["/api/leads/mine", "/api/leads", "/api/leads/dashboard", "/api/leads/1", "/api/leads/access"]) {
    const r = await call("GET", p, null);
    assert.equal(r.status, 401, p);
  }
});

test("A6 tampered / expired-style JWT → 401", async () => {
  const [h, , s] = S.emp.split(".");
  const fake = Buffer.from(JSON.stringify({ userId: 1, role: "admin", exp: 1 })).toString("base64url");
  const r = await call("GET", "/api/leads/mine", `${h}.${fake}.${s}`);
  assert.equal(r.status, 401);
});

test("A7 employee with Leads on can use it on the web too: own leads only", async () => {
  const r = await call("GET", "/admin/leads/mine", S.empWeb);
  assert.equal(r.status, 200, r.body?.message);
  assert.ok(r.data.items.every((l) => l.owner?.id === S.nehaId || l.ownerId === S.nehaId), "only the employee's own leads");
  const all = await call("GET", "/admin/leads", S.empWeb);
  assert.equal(all.status, 200, all.body?.message);
  assert.ok(all.data.items.every((l) => l.owner?.id === S.nehaId || l.ownerId === S.nehaId), "/leads is scoped to own leads");
});

// ── B. Module activation ──────────────────────────────────────────────────
test("B1 admin disables Leads for the employee → app APIs 403, profile false", async () => {
  const r = await call("PATCH", `/api/employees/${S.nehaId}/modules`, S.admin, { leads: false });
  assert.equal(r.status, 200, r.body?.message);
  assert.equal(r.data.modules.leads, false);
  for (const p of ["/api/leads/mine", "/api/leads", "/api/leads/dashboard", "/api/leads/options/products"]) {
    const x = await call("GET", p, S.emp);
    assert.equal(x.status, 403, p);
    assert.equal(x.data?.code, "LEADS_DISABLED", p);
  }
  const w = await call("GET", "/admin/leads/mine", S.empWeb);
  assert.equal(w.status, 403, "web token is blocked too when Leads is off");
  assert.equal(w.data?.code, "LEADS_DISABLED");
  const c = await call("POST", "/api/leads", S.emp, { customerId: 1 });
  assert.equal(c.status, 403);
  const prof = await call("GET", "/api/getprofile", S.emp);
  assert.equal(prof.data?.leadsEnabled ?? prof.data?.user?.leadsEnabled, false);
  const acc = await call("GET", "/api/leads/access", S.emp);
  assert.equal(acc.status, 200);
  assert.equal(acc.data.enabled, false);
});

test("B2 manager and employee cannot switch modules (403)", async () => {
  const m = await call("PATCH", `/api/employees/${S.nehaId}/modules`, S.manager, { leads: true });
  assert.equal(m.status, 403);
  const e = await call("PATCH", `/api/employees/${S.nehaId}/modules`, S.emp, { leads: true });
  assert.equal(e.status, 403);
  const b = await call("POST", "/api/leads/modules/bulk", S.manager, { userIds: [S.nehaId], enabled: true });
  assert.equal(b.status, 403);
  const l = await call("GET", "/api/leads/modules/employees", S.manager);
  assert.equal(l.status, 403);
});

test("B3 bulk enable → employee sees Leads (profile true, APIs 200)", async () => {
  const r = await call("POST", "/api/leads/modules/bulk", S.admin, { userIds: [S.nehaId, S.teamMate.id, S.otherTeam.id], enabled: true });
  assert.equal(r.status, 200, r.body?.message);
  const off = await call("POST", "/api/leads/modules/bulk", S.admin, { userIds: [S.disabledEmp.id], enabled: false });
  assert.equal(off.status, 200);
  const prof = await call("GET", "/api/getprofile", S.emp);
  assert.equal(prof.data?.leadsEnabled ?? prof.data?.user?.leadsEnabled, true);
  const acc = await call("GET", "/api/leads/access", S.emp);
  assert.equal(acc.data.enabled, true);
  assert.equal((await call("GET", "/api/leads/mine", S.emp)).status, 200);
  const one = await call("GET", `/api/employees/${S.nehaId}/modules`, S.admin);
  assert.equal(one.data.modules.leads, true);
});

test("B4 bulk switch refuses people outside the company / non-employees", async () => {
  const r = await call("POST", "/api/leads/modules/bulk", S.admin, { userIds: [S.managerId], enabled: true });
  assert.equal(r.status, 403);
  const bad = await call("POST", "/api/leads/modules/bulk", S.admin, { userIds: [S.nehaId], enabled: "yes" });
  assert.equal(bad.status, 400);
});

// ── C. Creation ───────────────────────────────────────────────────────────
test("C0 lookups: customers and inventory products of the company", async () => {
  const c = await call("GET", "/api/leads/options/customers?limit=20", S.emp);
  assert.equal(c.status, 200);
  assert.ok(c.data.length >= 2, "need at least 2 customers in the demo company");
  // Fresh customers per run, so existing open leads (real or from earlier
  // runs) can't trip the one-open-lead-per-customer-and-owner rule.
  S.customers = [];
  const base = String(Date.now()).slice(-8);
  for (let i = 0; i < 4; i++) {
    const r = await call("POST", "/api/create-client", S.emp, {
      name: `LeadTest ${uniq}-${i}`, companyName: `LeadTest Co ${uniq}-${i}`, state: "Maharashtra", country: "India", mobile: `8${i}${base}`,
    });
    assert.ok([200, 201].includes(r.status), `create-client: ${r.body?.message}`);
    S.customers.push(r.data);
  }
  const found = await call("GET", `/api/leads/options/customers?search=${encodeURIComponent(`LeadTest ${uniq}`)}`, S.emp);
  assert.equal(found.data.length, 4, "new customers are searchable in the lead picker");
  const p = await call("GET", "/api/leads/options/products?limit=50", S.emp);
  assert.equal(p.status, 200);
  assert.ok(p.data.length >= 2, "need at least 2 inventory items");
  // Prefer items with a price; untracked first so sale orders aren't blocked by stock.
  S.products = [...p.data].sort((a, b) => Number(a.trackStock) - Number(b.trackStock) || b.price - a.price);
  S.P1 = S.products[0];
  S.P2 = S.products[1];
  const own = await call("GET", "/api/leads/options/owners", S.manager);
  assert.equal(own.status, 200);
  assert.ok(own.data.some((o) => o.isSelf), "manager can own leads");
  assert.ok(!own.data.some((o) => o.id === S.otherTeam.id), "other team not offered to manager");
  assert.ok(!own.data.some((o) => o.id === S.disabledEmp.id), "Leads-disabled employee not offered");
});

test("C1 employee creates a lead (existing customer) — New, owner/creator/timestamps set", async () => {
  const before = (await call("GET", `/api/leads/options/products?search=${encodeURIComponent(S.P1.name)}`, S.emp)).data.find((x) => x.id === S.P1.id);
  const r = await call("POST", "/api/leads", S.emp, {
    customerId: S.customers[0].id,
    products: [{ productId: S.P1.id, quantity: 2 }, { productId: S.P2.id, quantity: 1 }],
    source: "Walk-in",
    notes: `Integration test ${uniq}`,
    nextFollowUpDate: istToday(),
  });
  assert.equal(r.status, 201, r.body?.message);
  const L = r.data;
  assert.equal(L.status, "new");
  assert.equal(L.owner.id, S.nehaId);
  assert.equal(L.createdBy.id, S.nehaId);
  assert.equal(L.source, "walk_in");
  assert.ok(L.createdAt && !Number.isNaN(Date.parse(L.createdAt)));
  assert.equal(L.history[0].event, "CREATED");
  assert.equal(L.products.length, 2);
  // D: price from inventory, stock untouched by a lead.
  const line = L.products.find((x) => x.productId === S.P1.id);
  assert.equal(line.price, S.P1.price);
  const after = (await call("GET", `/api/leads/options/products?search=${encodeURIComponent(S.P1.name)}`, S.emp)).data.find((x) => x.id === S.P1.id);
  assert.equal(after.stockQuantity, before.stockQuantity, "creating a lead must not change stock");
  S.L1 = L;
});

test("C2 same customer + owner can't get a second open lead (409); requestKey replays", async () => {
  const dup = await call("POST", "/api/leads", S.emp, { customerId: S.customers[0].id });
  assert.equal(dup.status, 409);
  assert.equal(dup.data?.code, "DUPLICATE_OPEN_LEAD");
  const key = `k-${uniq}`;
  const a = await call("POST", "/api/leads", S.emp, { customerId: S.customers[1].id, requestKey: key, products: [{ productId: S.P1.id, quantity: 1 }] });
  assert.equal(a.status, 201, a.body?.message);
  const b = await call("POST", "/api/leads", S.emp, { customerId: S.customers[1].id, requestKey: key });
  assert.equal(b.status, 200);
  assert.equal(b.data.id, a.data.id);
  S.L2 = a.data;
});

test("C3 validation: customer, follow-up date, source", async () => {
  const cases = [
    [{}, 400, /Customer is required/],
    [{ customerId: "abc" }, 400, /customerId/],
    [{ customerId: 999999999 }, 400, /Customer not found/],
    [{ customerId: S.customers[2]?.id ?? S.customers[0].id, nextFollowUpDate: "2026-02-30" }, 400, /valid date/],
    [{ customerId: S.customers[2]?.id ?? S.customers[0].id, nextFollowUpDate: daysFromToday(-1) }, 400, /past/],
    [{ customerId: S.customers[2]?.id ?? S.customers[0].id, source: "Newspaper" }, 400, /Lead source/],
  ];
  for (const [body, status, re] of cases) {
    const r = await call("POST", "/api/leads", S.emp, body);
    assert.equal(r.status, status, JSON.stringify(body));
    assert.match(r.body.message, re);
  }
});

test("D1 product validation: unknown id, zero/negative qty, typed name", async () => {
  const cid = S.customers[2]?.id ?? S.customers[0].id;
  const cases = [
    [[{ productId: 999999999, quantity: 1 }], /not in your company's inventory/],
    [[{ productId: S.P1.id, quantity: 0 }], /greater than zero/],
    [[{ productId: S.P1.id, quantity: -3 }], /greater than zero/],
    [[{ name: "My own product", quantity: 1 }], /inventory/],
  ];
  for (const [products, re] of cases) {
    const r = await call("POST", "/api/leads", S.emp, { customerId: cid, products });
    assert.equal(r.status, 400, JSON.stringify(products));
    assert.match(r.body.message, re);
  }
});

test("C4 employee can't create a lead for someone else (403)", async () => {
  const r = await call("POST", "/api/leads", S.emp, { customerId: S.customers[0].id, ownerId: S.teamMate.id });
  assert.equal(r.status, 403);
});

test("C5 employee adds a NEW customer, then a lead for it (empty notes ok)", async () => {
  const mobile = `9${String(Date.now()).slice(-9)}`;
  const cl = await call("POST", "/api/create-client", S.emp, {
    name: `Lead Test ${uniq}`, companyName: `Lead Test Co ${uniq}`, state: "Maharashtra", country: "India", mobile, email: `lead.${uniq}@example.test`,
  });
  assert.ok([200, 201].includes(cl.status), cl.body?.message);
  const r = await call("POST", "/api/leads", S.emp, { customerId: cl.data.id, notes: "" });
  assert.equal(r.status, 201, r.body?.message);
  assert.equal(r.data.notes, null);
  S.newClientLead = r.data;
});

test("C6 manager creates for self (default owner) and for a team member", async () => {
  const self = await call("POST", "/api/leads", S.managerApp, { customerId: S.customers[0].id, source: "call" });
  assert.equal(self.status, 201, self.body?.message);
  assert.equal(self.data.owner.id, S.managerId);
  S.LM = self.data;
  const team = await call("POST", "/admin/leads", S.manager, { customerId: S.customers[0].id, ownerId: S.teamMate.id, source: "referral" });
  assert.equal(team.status, 201, team.body?.message);
  assert.equal(team.data.owner.id, S.teamMate.id);
  S.LT = team.data;
});

test("C7 manager can't assign outside the team (403)", async () => {
  const r = await call("POST", "/admin/leads", S.manager, { customerId: S.customers[1].id, ownerId: S.otherTeam.id });
  assert.equal(r.status, 403);
});

test("C8 admin must choose an eligible owner; Leads-disabled owner refused", async () => {
  const none = await call("POST", "/admin/leads", S.admin, { customerId: S.customers[1].id });
  assert.equal(none.status, 400);
  const disabled = await call("POST", "/admin/leads", S.admin, { customerId: S.customers[1].id, ownerId: S.disabledEmp.id });
  assert.equal(disabled.status, 400);
  assert.equal(disabled.data?.code, "OWNER_LEADS_DISABLED");
  const ok = await call("POST", "/admin/leads", S.admin, { customerId: S.customers[1].id, ownerId: S.otherTeam.id, source: "visit" });
  assert.equal(ok.status, 201, ok.body?.message);
  assert.equal(ok.data.owner.id, S.otherTeam.id);
  S.LX = ok.data;
});

// ── E. Status ─────────────────────────────────────────────────────────────
test("E1 status path New→Contacted→Interested→Lost→New→Lost→Contacted, history + actor", async () => {
  const path = ["contacted", "interested", "lost", "new", "lost", "contacted"];
  for (const s of path) {
    const r = await call("POST", `/api/leads/${S.L2.id}/status`, S.emp, { status: s });
    assert.equal(r.status, 200, `${s}: ${r.body?.message}`);
    assert.equal(r.data.status, s);
  }
  const d = (await call("GET", `/api/leads/${S.L2.id}`, S.emp)).data;
  const changes = d.history.filter((h) => h.event === "STATUS_CHANGE");
  assert.equal(changes.length, path.length);
  assert.deepEqual(changes.map((h) => h.newValue), path);
  assert.equal(changes[0].oldValue, "new");
  assert.ok(changes.every((h) => h.changedBy.id === S.nehaId && !Number.isNaN(Date.parse(h.changedAt))));
});

test("E2 New→Interested and Interested→Lost by the manager (team lead)", async () => {
  const a = await call("POST", `/admin/leads/${S.LT.id}/status`, S.manager, { status: "interested" });
  assert.equal(a.status, 200);
  const b = await call("POST", `/admin/leads/${S.LT.id}/status`, S.manager, { status: "lost" });
  assert.equal(b.status, 200);
  const d = (await call("GET", `/admin/leads/${S.LT.id}`, S.manager)).data;
  assert.equal(d.history.at(-1).changedBy.id, S.managerId);
});

test("E3 manual Won allowed and reversible until an order exists; same status refused; unknown status refused", async () => {
  const w = await call("POST", `/api/leads/${S.L2.id}/status`, S.emp, { status: "won" });
  assert.equal(w.status, 200, w.body?.message);
  assert.equal(w.data.status, "won");
  assert.equal(w.data.permissions.canCreateSalesOrder, true);
  const back = await call("POST", `/api/leads/${S.L2.id}/status`, S.emp, { status: "contacted" });
  assert.equal(back.status, 200);
  assert.equal(back.data.wonAt, null);
  const same = await call("POST", `/api/leads/${S.L2.id}/status`, S.emp, { status: "contacted" });
  assert.equal(same.status, 400);
  const bad = await call("POST", `/api/leads/${S.L2.id}/status`, S.emp, { status: "closed" });
  assert.equal(bad.status, 400);
});

test("E4 unauthorized status update: employee on another's lead, manager on other team → 404", async () => {
  assert.equal((await call("POST", `/api/leads/${S.LX.id}/status`, S.emp, { status: "contacted" })).status, 404);
  assert.equal((await call("POST", `/admin/leads/${S.LX.id}/status`, S.manager, { status: "contacted" })).status, 404);
});

// ── F. Visibility ─────────────────────────────────────────────────────────
test("F1 employee sees only own leads (mine and /leads)", async () => {
  for (const p of ["/api/leads/mine?limit=100", "/api/leads?limit=100"]) {
    const r = await call("GET", p, S.emp);
    assert.equal(r.status, 200);
    assert.ok(r.data.items.length > 0);
    assert.ok(r.data.items.every((l) => l.owner.id === S.nehaId), p);
  }
  assert.equal((await call("GET", `/api/leads/${S.LX.id}`, S.emp)).status, 404);
  assert.equal((await call("GET", `/api/leads/${S.LT.id}`, S.emp)).status, 404);
});

test("F2 manager sees team leads, not other team's", async () => {
  const r = await call("GET", "/admin/leads?limit=100", S.manager);
  assert.equal(r.status, 200);
  const ids = r.data.items.map((l) => l.id);
  assert.ok(ids.includes(S.L1.id) && ids.includes(S.LT.id) && ids.includes(S.LM.id));
  assert.ok(!ids.includes(S.LX.id));
  assert.equal((await call("GET", `/admin/leads/${S.LX.id}`, S.manager)).status, 404);
  const filtered = await call("GET", `/admin/leads?owner=${S.otherTeam.id}`, S.manager);
  assert.equal(filtered.data.items.length, 0, "owner filter can't widen a manager's scope");
});

test("F3 admin sees all company leads", async () => {
  const r = await call("GET", "/admin/leads?limit=100", S.admin);
  const ids = r.data.items.map((l) => l.id);
  for (const L of [S.L1, S.L2, S.LT, S.LM, S.LX]) assert.ok(ids.includes(L.id), `lead ${L.id}`);
});

test("F4 unknown / other-company lead ids → 404, bad id → 400", async () => {
  assert.equal((await call("GET", "/admin/leads/999999999", S.admin)).status, 404);
  assert.equal((await call("GET", "/admin/leads/abc", S.admin)).status, 400);
});

// ── G. Editing ────────────────────────────────────────────────────────────
test("G1 employee edits own products (qty change, remove, add), notes and follow-up; history UPDATED", async () => {
  const r = await call("PATCH", `/api/leads/${S.L1.id}`, S.emp, {
    products: [{ productId: S.P1.id, quantity: 5 }],
    notes: "Updated by employee",
    nextFollowUpDate: daysFromToday(3),
  });
  assert.equal(r.status, 200, r.body?.message);
  assert.equal(r.data.products.length, 1);
  assert.equal(r.data.products[0].quantity, 5);
  assert.equal(r.data.notes, "Updated by employee");
  assert.equal(String(r.data.nextFollowUpDate).slice(0, 10), daysFromToday(3));
  const upd = r.data.history.filter((h) => h.event === "UPDATED").at(-1);
  assert.ok(upd && upd.changedBy.id === S.nehaId);
  assert.ok(Object.keys(upd.meta.changes).includes("products"));
});

test("G2 lead API can't edit customer contact details / status / owner (400)", async () => {
  for (const body of [{ customerMobile: "9999999999" }, { customerId: S.customers[1].id }, { status: "won" }, { ownerId: S.teamMate.id }]) {
    const r = await call("PATCH", `/api/leads/${S.L1.id}`, S.emp, body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("G3 edits outside scope → 404; manager edits team lead, admin edits any", async () => {
  assert.equal((await call("PATCH", `/api/leads/${S.LX.id}`, S.emp, { notes: "x" })).status, 404);
  assert.equal((await call("PATCH", `/admin/leads/${S.LX.id}`, S.manager, { notes: "x" })).status, 404);
  assert.equal((await call("PATCH", `/admin/leads/${S.L1.id}`, S.manager, { notes: "Manager note" })).status, 200);
  assert.equal((await call("PATCH", `/admin/leads/${S.LX.id}`, S.admin, { source: "other" })).status, 200);
});

// ── H. Movement ───────────────────────────────────────────────────────────
test("H1 manager moves a team lead: owner changes, status/products/notes/history kept", async () => {
  const before = (await call("GET", `/admin/leads/${S.L2.id}`, S.manager)).data;
  const r = await call("POST", `/admin/leads/${S.L2.id}/move`, S.manager, { ownerId: S.teamMate.id, reason: "territory" });
  assert.equal(r.status, 200, r.body?.message);
  const after = r.data;
  assert.equal(after.owner.id, S.teamMate.id);
  assert.equal(after.status, before.status);
  assert.deepEqual(after.products.map((p) => [p.productId, p.quantity]), before.products.map((p) => [p.productId, p.quantity]));
  assert.equal(after.notes, before.notes);
  assert.equal(after.history.length, before.history.length + 1);
  const mv = after.history.at(-1);
  assert.equal(mv.event, "MOVED");
  assert.equal(Number(mv.oldValue), S.nehaId);
  assert.equal(Number(mv.newValue), S.teamMate.id);
  assert.equal(mv.changedBy.id, S.managerId);
});

test("H2 old owner loses it, new owner has it", async () => {
  const mine = await call("GET", "/api/leads/mine?limit=100", S.emp);
  assert.ok(!mine.data.items.some((l) => l.id === S.L2.id));
  assert.equal((await call("GET", `/api/leads/${S.L2.id}`, S.emp)).status, 404);
  const team = await call("GET", `/admin/leads?owner=${S.teamMate.id}&limit=100`, S.manager);
  assert.ok(team.data.items.some((l) => l.id === S.L2.id));
});

test("H3 moves refused: other team (403), Leads-disabled (400), employee (403), same owner (400)", async () => {
  assert.equal((await call("POST", `/admin/leads/${S.L2.id}/move`, S.manager, { ownerId: S.otherTeam.id })).status, 403);
  const dis = await call("POST", `/admin/leads/${S.L2.id}/move`, S.admin, { ownerId: S.disabledEmp.id });
  assert.equal(dis.status, 400);
  assert.equal((await call("POST", `/api/leads/${S.L1.id}/move`, S.emp, { ownerId: S.teamMate.id })).status, 403);
  assert.equal((await call("POST", `/admin/leads/${S.L2.id}/move`, S.admin, { ownerId: S.teamMate.id })).status, 400);
  assert.equal((await call("POST", `/admin/leads/${S.L2.id}/move`, S.admin, { ownerId: 999999999 })).status, 403);
});

test("H4 admin moves it back → employee notified once (in-app), with lead info", async () => {
  const r = await call("POST", `/admin/leads/${S.L2.id}/move`, S.admin, { ownerId: S.nehaId });
  assert.equal(r.status, 200, r.body?.message);
  const n = await call("GET", "/api/notifications?limit=20", S.emp);
  const rows = n.data?.data || n.data?.rows || n.data || [];
  const hits = rows.filter((x) => x.type === "lead" && String(x.data?.leadId) === String(S.L2.id) && x.data?.event === "lead_moved");
  assert.equal(hits.length, 1, "exactly one move notification");
  assert.equal(String(hits[0].data.previousOwnerId), String(S.teamMate.id));
  assert.equal(String(hits[0].data.newOwnerId), String(S.nehaId));
  assert.ok(hits[0].data.customerName && hits[0].data.actorName && hits[0].data.at);
});

test("L1 assignment on creation notifies the owner; own creation does not", async () => {
  const n = await call("GET", "/api/notifications?limit=50", S.emp);
  const rows = n.data?.data || n.data?.rows || n.data || [];
  assert.ok(!rows.some((x) => x.type === "lead" && String(x.data?.leadId) === String(S.L1.id)), "no notification for your own lead");
  // Admin assigns a lead to the employee → one "lead_assigned".
  const cid = S.customers[2]?.id ?? S.customers[1].id;
  const c = await call("POST", "/admin/leads", S.admin, { customerId: cid, ownerId: S.nehaId });
  assert.equal(c.status, 201, c.body?.message);
  S.L3 = c.data;
  const n2 = await call("GET", "/api/notifications?limit=50", S.emp);
  const rows2 = n2.data?.data || n2.data?.rows || n2.data || [];
  assert.equal(rows2.filter((x) => x.type === "lead" && String(x.data?.leadId) === String(S.L3.id) && x.data?.event === "lead_assigned").length, 1);
});

// ── I. Sales order from a lead ────────────────────────────────────────────
const orderBody = (prefill) => {
  const items = prefill.items.map((it, i) => ({ index: i + 1, ...it, value: it.quantity * it.rate }));
  const subTotal = items.reduce((s, it) => s + it.value, 0);
  return { customerName: prefill.customerName, items, subTotal, totalValue: subTotal, status: "draft", billToName: prefill.billTo.name };
};

test("I1 prefill: customer + products + quantities at inventory price", async () => {
  const r = await call("GET", `/api/leads/${S.L1.id}/sales-order/prefill`, S.emp);
  assert.equal(r.status, 200, r.body?.message);
  assert.equal(r.data.customerId, S.L1.customerId);
  assert.equal(r.data.items.length, 1);
  assert.equal(r.data.items[0].subCategoryId, S.P1.id);
  assert.equal(r.data.items[0].quantity, 5);
  assert.equal(r.data.items[0].rate, S.P1.price);
  S.prefill1 = r.data;
});

test("I2 failed order (invalid items) leaves the lead unchanged", async () => {
  const before = (await call("GET", `/api/leads/${S.L1.id}`, S.emp)).data;
  const r = await call("POST", `/api/leads/${S.L1.id}/sales-order`, S.emp, { customerName: "x", items: [{ itemName: "x", quantity: 0, rate: 1 }] });
  assert.equal(r.status, 400);
  const after = (await call("GET", `/api/leads/${S.L1.id}`, S.emp)).data;
  assert.equal(after.status, before.status);
  assert.equal(after.salesOrder, null);
});

test("I3 create order from a lead → Won, order linked, owner credited; second order refused", async (t) => {
  if (!(S.P1.price > 0)) return t.skip("BLOCKED: no priced inventory item in the demo company");
  const r = await call("POST", `/api/leads/${S.L1.id}/sales-order`, S.emp, orderBody(S.prefill1));
  if (r.status === 403 && /quotation:create/.test(r.body?.message || "")) return t.skip("BLOCKED: demo employee has no quotation:create permission");
  assert.equal(r.status, 201, r.body?.message);
  const order = r.data.salesOrder;
  assert.equal(order.userId, S.nehaId, "order belongs to the lead owner (sales credit)");
  assert.equal(r.data.lead.status, "won");
  assert.equal(r.data.lead.salesOrder.id, order.id);
  assert.equal(r.data.lead.history.at(-1).newValue, "won");
  S.order1 = order;
  const again = await call("POST", `/api/leads/${S.L1.id}/sales-order`, S.emp, orderBody(S.prefill1));
  assert.equal(again.status, 409);
  assert.equal(again.data?.code, "LEAD_ALREADY_WON");
  // Counts in the employee's own sales (My Sales).
  const ms = await call("GET", "/api/my-sales/sale-orders?limit=50", S.emp);
  if (ms.status === 200) {
    const list = ms.data?.items || ms.data?.data || ms.data?.rows || [];
    assert.ok(JSON.stringify(list).includes(String(order.quotationNumber)), "order visible in My Sales");
  }
});

test("I4 Won lead is closed: no status change, edit or move", async (t) => {
  if (!S.order1) return t.skip("BLOCKED: depends on I3");
  assert.equal((await call("POST", `/api/leads/${S.L1.id}/status`, S.emp, { status: "lost" })).status, 409);
  assert.equal((await call("PATCH", `/api/leads/${S.L1.id}`, S.emp, { notes: "x" })).status, 409);
  assert.equal((await call("POST", `/admin/leads/${S.L1.id}/move`, S.admin, { ownerId: S.teamMate.id })).status, 409);
  assert.equal((await call("GET", `/api/leads/${S.L1.id}/sales-order/prefill`, S.emp)).status, 409);
});

test("I5 concurrent order requests create exactly one order", async (t) => {
  const pre = await call("GET", `/admin/leads/${S.L3.id}/sales-order/prefill`, S.admin);
  assert.equal(pre.status, 200);
  if (!pre.data.items.length) {
    const up = await call("PATCH", `/admin/leads/${S.L3.id}`, S.admin, { products: [{ productId: S.P1.id, quantity: 1 }] });
    assert.equal(up.status, 200);
  }
  const prefill = (await call("GET", `/admin/leads/${S.L3.id}/sales-order/prefill`, S.admin)).data;
  if (!(prefill.items[0]?.rate > 0)) return t.skip("BLOCKED: no priced inventory item");
  const body = orderBody(prefill);
  const results = await Promise.all(Array.from({ length: 4 }, () => call("POST", `/admin/leads/${S.L3.id}/sales-order`, S.admin, body)));
  const codes = results.map((x) => x.status).sort();
  if (codes.every((c) => c === 403)) return t.skip("BLOCKED: admin has no quotation:create permission");
  assert.equal(codes.filter((c) => c === 201).length, 1, `codes: ${codes}`);
  assert.equal(codes.filter((c) => c === 409).length, 3, `codes: ${codes}`);
  const won = results.find((x) => x.status === 201).data;
  assert.equal(won.salesOrder.userId, S.nehaId, "admin-created order still credited to the lead owner");
  S.order3 = won.salesOrder;
});

test("I6 order from a reopened Lost lead (Lost → Contacted → order)", async (t) => {
  // LT is Lost (E2); reopen then order as the manager.
  assert.equal((await call("POST", `/admin/leads/${S.LT.id}/status`, S.manager, { status: "contacted" })).status, 200);
  const up = await call("PATCH", `/admin/leads/${S.LT.id}`, S.manager, { products: [{ productId: S.P1.id, quantity: 2 }] });
  assert.equal(up.status, 200);
  const prefill = (await call("GET", `/admin/leads/${S.LT.id}/sales-order/prefill`, S.manager)).data;
  if (!(prefill.items[0]?.rate > 0)) return t.skip("BLOCKED: no priced inventory item");
  const r = await call("POST", `/admin/leads/${S.LT.id}/sales-order`, S.manager, orderBody(prefill));
  if (r.status === 403) return t.skip(`BLOCKED: ${r.body?.message}`);
  assert.equal(r.status, 201, r.body?.message);
  assert.equal(r.data.lead.status, "won");
  S.orderT = r.data.salesOrder;
});

// ── J. Dashboard ──────────────────────────────────────────────────────────
const sumCounts = (d) => Object.values(d.counts).reduce((a, b) => a + b, 0);

test("J1 employee dashboard = own leads only; numbers consistent", async () => {
  const d = (await call("GET", "/api/leads/dashboard", S.emp)).data;
  const mine = (await call("GET", "/api/leads/mine?limit=1", S.emp)).data;
  assert.equal(d.total, mine.pagination.total);
  assert.equal(sumCounts(d), d.total);
  assert.equal(d.conversionRate, d.total ? Math.round((d.counts.won / d.total) * 1000) / 10 : 0);
  assert.deepEqual(d.employeePerformance, []);
});

test("J2 manager + admin dashboards match their lists; performance rows add up", async () => {
  for (const tok of [S.manager, S.admin]) {
    const d = (await call("GET", "/admin/leads/dashboard", tok)).data;
    const list = (await call("GET", "/admin/leads?limit=1", tok)).data;
    assert.equal(d.total, list.pagination.total);
    assert.equal(sumCounts(d), d.total);
    assert.equal(d.employeePerformance.reduce((s, r) => s + r.total, 0), d.total, "no duplicated totals");
    assert.equal(d.employeePerformance.reduce((s, r) => s + r.won, 0), d.counts.won);
    const ov = d.employeePerformance.reduce((s, r) => s + r.orderValue, 0);
    assert.ok(Math.abs(ov - d.orderValue) < 0.01, "order value adds up");
    // Won count = list filtered by status=won.
    const won = (await call("GET", "/admin/leads?status=won&limit=1", tok)).data.pagination.total;
    assert.equal(d.counts.won, won);
  }
  const m = (await call("GET", "/admin/leads/dashboard", S.manager)).data;
  assert.ok(!m.employeePerformance.some((r) => r.ownerId === S.otherTeam.id), "manager dashboard excludes other team");
  const a = (await call("GET", "/admin/leads/dashboard", S.admin)).data;
  assert.ok(a.employeePerformance.some((r) => r.ownerId === S.otherTeam.id), "admin dashboard is company-wide");
});

test("J3 order value from leads = sum of linked order totals", async (t) => {
  if (!S.order1) return t.skip("BLOCKED: depends on I3");
  const d = (await call("GET", `/admin/leads/dashboard?owner=${S.nehaId}`, S.admin)).data;
  const won = (await call("GET", `/admin/leads?owner=${S.nehaId}&status=won&limit=100`, S.admin)).data.items;
  const expected = won.filter((l) => !["cancelled", "deleted", "rejected"].includes(l.salesOrder?.status)).reduce((s, l) => s + (l.salesOrder?.totalValue || 0), 0);
  assert.ok(Math.abs(d.orderValue - expected) < 0.01, `${d.orderValue} vs ${expected}`);
});

test("J4 filters: date range, source, owner; follow-ups today/overdue match the list", async () => {
  const future = (await call("GET", `/admin/leads/dashboard?from=${daysFromToday(30)}&to=${daysFromToday(31)}`, S.admin)).data;
  assert.equal(future.total, 0);
  assert.equal(future.conversionRate, 0);
  const today = (await call("GET", `/admin/leads/dashboard?from=${istToday()}&to=${istToday()}`, S.admin)).data;
  assert.ok(today.total >= 5, "leads created today counted");
  const src = (await call("GET", "/admin/leads/dashboard?source=referral", S.admin)).data;
  const srcList = (await call("GET", "/admin/leads?source=referral&limit=1", S.admin)).data;
  assert.equal(src.total, srcList.pagination.total);
  const own = (await call("GET", `/admin/leads/dashboard?owner=${S.teamMate.id}`, S.admin)).data;
  assert.ok(own.employeePerformance.every((r) => r.ownerId === S.teamMate.id));
  const due = (await call("GET", "/admin/leads?followUp=today&limit=1", S.admin)).data.pagination.total;
  const over = (await call("GET", "/admin/leads?followUp=overdue&limit=1", S.admin)).data.pagination.total;
  const all = (await call("GET", "/admin/leads/dashboard", S.admin)).data;
  assert.equal(all.followUps.dueToday, due);
  assert.equal(all.followUps.overdue, over);
  const badRange = await call("GET", "/admin/leads/dashboard?from=2026-12-10&to=2026-12-01", S.admin);
  assert.equal(badRange.status, 400);
});

// ── K. Excel export ───────────────────────────────────────────────────────
test("K1 admin / manager export xlsx with filters; employee refused; empty export ok", async () => {
  for (const [tok, q] of [[S.admin, ""], [S.admin, "?status=won"], [S.manager, `?owner=${S.nehaId}&source=walk_in`], [S.admin, `?from=${daysFromToday(30)}&to=${daysFromToday(31)}`]]) {
    const r = await call("GET", `/admin/leads/export${q}`, tok, undefined, { raw: true });
    assert.equal(r.status, 200, q);
    assert.match(r.headers.get("content-type"), /spreadsheetml/);
    assert.match(r.headers.get("content-disposition"), /leads-\d{4}-\d{2}-\d{2}\.xlsx/);
    assert.equal(r.buffer.subarray(0, 2).toString(), "PK", "xlsx is a zip");
  }
  const e = await call("GET", "/api/leads/export", S.emp, undefined, { raw: true });
  assert.equal(e.status, 403);
});

// ── M. API conventions ────────────────────────────────────────────────────
test("M1 response shape, pagination and search", async () => {
  const p1 = await call("GET", "/admin/leads?limit=2&page=1", S.admin);
  assert.equal(p1.body.success, true);
  assert.equal(p1.body.code, 200);
  assert.equal(p1.data.items.length, 2);
  const p2 = await call("GET", "/admin/leads?limit=2&page=2", S.admin);
  assert.ok(!p2.data.items.some((x) => p1.data.items.map((y) => y.id).includes(x.id)), "pages don't overlap");
  const big = await call("GET", "/admin/leads?limit=100000", S.admin);
  assert.equal(big.data.pagination.limit, 100);
  const name = S.L1.customerName.slice(0, 4);
  const s = await call("GET", `/admin/leads?search=${encodeURIComponent(name)}`, S.admin);
  assert.ok(s.data.items.length > 0);
  const err = await call("GET", "/admin/leads?status=open", S.admin);
  assert.equal(err.status, 400);
  assert.equal(err.body.success, false);
});

test("M2 re-enabling restores access to historical leads; disabled owner's leads stay visible to admin + manager", async () => {
  const off = await call("PATCH", `/api/employees/${S.nehaId}/modules`, S.admin, { leads: false });
  assert.equal(off.status, 200);
  assert.equal((await call("GET", `/admin/leads/${S.L1.id}`, S.admin)).status, 200);
  assert.equal((await call("GET", `/admin/leads/${S.L1.id}`, S.manager)).status, 200);
  assert.equal((await call("GET", "/api/leads/mine", S.emp)).status, 403);
  const on = await call("PATCH", `/api/employees/${S.nehaId}/modules`, S.admin, { leads: true });
  assert.equal(on.status, 200);
  const mine = await call("GET", "/api/leads/mine?limit=100", S.emp);
  assert.equal(mine.status, 200);
  assert.ok(mine.data.items.some((l) => l.id === S.L1.id));
});
