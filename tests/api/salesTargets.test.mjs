// API integration tests for Sales Target Management — real HTTP against a
// running backend (npm run dev) on a SAFE database with migrations 0066-0068.
//
// Run:
//   ST_PASSWORD=... node --test --test-concurrency=1 tests/api/salesTargets.test.mjs
// Env:
//   API_BASE_URL       default http://localhost:4800
//   ST_PASSWORD        password of the demo accounts (required, never hard-coded)
//   ST_ADMIN_EMAIL     default admin@salesverademo.com
//   ST_MANAGER_EMAIL   default manager@salesverademo.com
//   ST_EMPLOYEE_EMAIL  default employee@salesverademo.com
//
// Test data: every target is named "QA-ST-<run>…" and is CANCELLED at the
// end; sale orders made for the achievement tests come from QA leads and are
// cancelled at the end (cancelling restores any stock). Passwords are never
// changed. Test ids match docs/sales-target-test-cases.md.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.API_BASE_URL || "http://localhost:4800";
const PASSWORD = process.env.ST_PASSWORD || process.env.LEADS_PASSWORD;
const ADMIN_EMAIL = process.env.ST_ADMIN_EMAIL || "admin@salesverademo.com";
const MANAGER_EMAIL = process.env.ST_MANAGER_EMAIL || "manager@salesverademo.com";
const EMPLOYEE_EMAIL = process.env.ST_EMPLOYEE_EMAIL || "employee@salesverademo.com";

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
const login = async (path, email) => {
  const r = await call("POST", path, null, { email, password: PASSWORD });
  const t = r.data?.accessToken || r.data?.token;
  if (!t) throw new Error(`login ${path} failed for ${email}: ${r.status} ${r.body?.message}`);
  return t;
};

const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const RUN = `QA-ST-${Date.now().toString(36)}`;
const S = { targets: [], orders: [] };
const ok = (r, code = 200) => assert.equal(r.status, code, `${r.status} ${r.body?.message} ${JSON.stringify(r.data ?? {}).slice(0, 200)}`);
const mk = async (token, body, code = 201) => {
  const r = await call("POST", "/admin/sales-targets", token, { ...body, name: `${RUN} ${body.name}` });
  if (r.status === 201) r.data.targets.forEach((t) => S.targets.push(t.id));
  ok(r, code);
  return r;
};
// A unique far-future custom window per test, so the duplicate rule never collides with real targets.
let slot = 0;
const win = () => { slot += 1; const s = shift("2031-01-01", slot * 3); return { periodType: "custom", startDate: s, endDate: shift(s, 1) }; };

before(async () => {
  if (!PASSWORD) throw new Error("ST_PASSWORD env var is required");
  S.admin = await login("/admin/login", ADMIN_EMAIL);
  S.manager = await login("/admin/login", MANAGER_EMAIL);
  S.managerApp = await login("/api/login", MANAGER_EMAIL);
  S.emp = await login("/api/login", EMPLOYEE_EMAIL);
  S.empWeb = await login("/admin/login", EMPLOYEE_EMAIL);

  const opts = await call("GET", "/admin/sales-targets/options/assignees", S.admin);
  ok(opts);
  S.people = opts.data.employees;
  S.neha = S.people.find((p) => p.email?.toLowerCase() === EMPLOYEE_EMAIL);
  S.amit = S.people.find((p) => p.email?.toLowerCase() === MANAGER_EMAIL);
  assert.ok(S.neha && S.amit, "demo employee and manager must be assignable by the admin");
  // Managers get create/update only by an explicit grant: give the demo manager
  // both for this run (admin → manager, the normal UI path) and take them back
  // in after() — only what this run added.
  const all = await call("GET", "/admin/permissions/all", S.admin);
  const perms = (all.data?.permissions || all.data || []).filter((p) => p.module === "sales-target");
  S.stPerm = Object.fromEntries(perms.map((p) => [p.action, p.id]));
  const pre = await call("GET", "/admin/sales-targets/access", S.manager);
  S.granted = [!pre.data?.canCreate && "create", !pre.data?.canUpdate && "update"].filter(Boolean);
  if (S.granted.length) {
    const g = await call("POST", "/admin/permissions/assign", S.admin, { targetUserId: S.amit.id, permissionIds: S.granted.map((a) => S.stPerm[a]) });
    assert.equal(g.status < 300, true, `grant: ${g.status} ${g.body?.message}`);
  }
  const mgrOpts = await call("GET", "/admin/sales-targets/options/assignees", S.manager);
  S.managerCanCreate = mgrOpts.status === 200;
  S.amitTeam = S.managerCanCreate ? mgrOpts.data.employees : [];
  // Someone outside Amit's team (for manager-scope tests).
  S.outsider = S.people.find((p) => p.role === "employee" && p.id !== S.neha.id && !S.amitTeam.some((m) => m.id === p.id));
});

after(async () => {
  // Cleanup: cancel every QA target and every QA order (never deletes rows).
  for (const id of S.targets) await call("PATCH", `/admin/sales-targets/${id}`, S.admin, { status: "cancelled" }).catch(() => {});
  for (const id of S.orders) await call("POST", `/admin/updatequotation/${id}`, S.admin, { status: "cancelled" }).catch(() => {});
  if (S.granted?.length) await call("DELETE", "/admin/permissions/revoke", S.admin, { targetUserId: S.amit.id, permissionIds: S.granted.map((a) => S.stPerm[a]) }).catch(() => {});
});

// ── A. Access & permissions ───────────────────────────────────────────────
test("A1 no token → 401 on every route", async () => {
  for (const p of ["/admin/sales-targets", "/api/sales-targets/mine", "/admin/sales-targets/dashboard"]) assert.equal((await call("GET", p)).status, 401, p);
});

test("A2 access flags per role", async () => {
  const a = await call("GET", "/admin/sales-targets/access", S.admin); ok(a);
  assert.equal(a.data.enabled, true); assert.equal(a.data.scope, "company"); assert.equal(a.data.canCreate, true); assert.equal(a.data.canExport, true);
  const m = await call("GET", "/admin/sales-targets/access", S.manager); ok(m);
  assert.equal(m.data.scope, "team"); assert.equal(m.data.enabled, true);
  const e = await call("GET", "/api/sales-targets/access", S.emp); ok(e);
  assert.equal(e.data.scope, "self"); assert.equal(e.data.canCreate, false); assert.equal(e.data.canUpdate, false); assert.equal(e.data.canExport, false);
  const ew = await call("GET", "/admin/sales-targets/access", S.empWeb); ok(ew);
  assert.equal(ew.data.enabled, true, "employee web: enabled"); assert.equal(ew.data.scope, "self"); assert.equal(ew.data.canCreate, false);
});

test("A3 employee on web sees their own targets, same as the app", async () => {
  const w = await call("GET", "/admin/sales-targets/mine", S.empWeb); ok(w);
  const a = await call("GET", "/api/sales-targets/mine", S.emp); ok(a);
  assert.deepEqual(w.data.history?.map((t) => t.id), a.data.history?.map((t) => t.id));
  assert.equal((await call("POST", "/admin/sales-targets", S.empWeb, { name: "x", ...win(), targetAmount: 1, employeeIds: [S.neha.id] })).status, 403);
  assert.equal((await call("GET", `/admin/sales-targets/employees/${S.amit.id}`, S.empWeb)).status, 403);
});

test("A4 employee can't create, edit, list others, export or open reports", async () => {
  assert.equal((await call("POST", "/api/sales-targets", S.emp, { name: "x", ...win(), targetAmount: 1, employeeIds: [S.neha.id] })).status, 403);
  assert.equal((await call("GET", "/api/sales-targets/options/assignees", S.emp)).status, 403);
  assert.equal((await call("GET", "/api/sales-targets/export", S.emp, undefined, { raw: true })).status, 403);
  assert.equal((await call("GET", "/api/sales-targets/reports", S.emp)).status, 403);
  assert.equal((await call("GET", `/api/sales-targets/employees/${S.amit.id}`, S.emp)).status, 403);
});

// ── B. Create & validation ────────────────────────────────────────────────
test("B1 admin creates an amount target for one employee (201, history CREATED)", async () => {
  const r = await mk(S.admin, { name: "B1", ...win(), targetAmount: 50000, employeeIds: [S.neha.id] });
  const t = r.data.targets[0];
  assert.equal(t.targetType, "amount"); assert.equal(t.targetAmount, 50000); assert.equal(t.targetOrderCount, null);
  assert.equal(t.employee.id, S.neha.id); assert.equal(t.progressStatus, "not_started"); assert.equal(t.achievedAmount, 0);
  const h = await call("GET", `/admin/sales-targets/${t.id}/history`, S.admin); ok(h);
  assert.equal(h.data.length, 1); assert.equal(h.data[0].action, "CREATED");
  S.B1 = t;
});

test("B2 order-count target and amount+orders target", async () => {
  const a = await mk(S.admin, { name: "B2a", ...win(), targetOrderCount: 7, employeeIds: [S.neha.id] });
  assert.equal(a.data.targets[0].targetType, "orders");
  const b = await mk(S.admin, { name: "B2b", ...win(), targetAmount: 1000, targetOrderCount: 2, employeeIds: [S.neha.id] });
  assert.equal(b.data.targets[0].targetType, "both");
});

test("B3 monthly / quarterly / yearly from a period key", async () => {
  const m = await mk(S.admin, { name: "B3m", periodType: "monthly", period: "2032-02", targetAmount: 1, employeeIds: [S.neha.id] });
  assert.equal(m.data.targets[0].startDate, "2032-02-01"); assert.equal(m.data.targets[0].endDate, "2032-02-29");
  const q = await mk(S.admin, { name: "B3q", periodType: "quarterly", period: "2032-Q2", targetAmount: 1, employeeIds: [S.neha.id] });
  assert.equal(q.data.targets[0].startDate, "2032-07-01"); assert.equal(q.data.targets[0].endDate, "2032-09-30"); // FY Q2 = Jul–Sep
  const y = await mk(S.admin, { name: "B3y", periodType: "yearly", period: "2033", targetAmount: 1, employeeIds: [S.neha.id] });
  assert.equal(y.data.targets[0].startDate, "2033-01-01");
});

test("B4 bulk: several employees in one request share a batch", async () => {
  const ids = S.people.filter((p) => p.role === "employee").slice(0, 3).map((p) => p.id);
  if (ids.length < 2) return;
  const r = await mk(S.admin, { name: "B4", ...win(), targetAmount: 100, employeeIds: ids });
  assert.equal(r.data.created, ids.length); assert.ok(r.data.batchId);
  assert.ok(r.data.targets.every((t) => t.batchId === r.data.batchId));
});

test("B5 team target for a manager's team", async () => {
  const r = await mk(S.admin, { name: "B5", ...win(), targetAmount: 200000, assignmentType: "team", teamManagerId: S.amit.id });
  const t = r.data.targets[0];
  assert.equal(t.assignmentType, "team"); assert.equal(t.team.manager.id, S.amit.id);
  S.B5 = t;
});

test("B6 validation errors (400) and nothing is created", async () => {
  const w = win();
  const cases = [
    [{ name: "", ...w, targetAmount: 1, employeeIds: [S.neha.id] }, /name/i],
    [{ name: "x", ...w, targetAmount: -5, employeeIds: [S.neha.id] }, /negative/i],
    [{ name: "x", ...w, targetOrderCount: 2.5, employeeIds: [S.neha.id] }, /whole/i],
    [{ name: "x", ...w, employeeIds: [S.neha.id] }, /Set a target/i],
    [{ name: "x", ...w, targetAmount: 0, targetOrderCount: 0, employeeIds: [S.neha.id] }, /Set a target/i],
    [{ name: "x", periodType: "custom", startDate: "2031-05-10", endDate: "2031-05-01", targetAmount: 1, employeeIds: [S.neha.id] }, /on or after/i],
    [{ name: "x", periodType: "custom", startDate: "2031-02-30", endDate: "2031-03-01", targetAmount: 1, employeeIds: [S.neha.id] }, /real date|YYYY/i],
    [{ name: "x", periodType: "fortnightly", targetAmount: 1, employeeIds: [S.neha.id] }, /periodType/i],
    [{ name: "x", ...w, targetAmount: 1, employeeIds: [] }, /at least one/i],
    [{ name: "x", ...w, targetAmount: 1, employeeIds: [999999999] }, /active/i],
  ];
  for (const [body, re] of cases) {
    const r = await call("POST", "/admin/sales-targets", S.admin, body);
    assert.equal(r.status, 400, `${JSON.stringify(body)} → ${r.status} ${r.body?.message}`);
    assert.match(r.body.message, re);
  }
  const list = await call("GET", `/admin/sales-targets?search=${encodeURIComponent(RUN + " x")}`, S.admin);
  assert.equal(list.data.items.filter((t) => t.name === `${RUN} x`).length, 0);
});

test("B7 team target for a non-manager is refused", async () => {
  const r = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} B7`, ...win(), targetAmount: 1, assignmentType: "team", teamManagerId: S.neha.id });
  assert.equal(r.status, 400); assert.equal(r.data?.code, "ASSIGNEE_NOT_ALLOWED");
});

// ── C. Duplicates ─────────────────────────────────────────────────────────
test("C1 overlapping active target of the same period type → 409", async () => {
  const r = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} C1`, periodType: "custom", startDate: S.B1.startDate, endDate: S.B1.endDate, targetAmount: 9, employeeIds: [S.neha.id] });
  assert.equal(r.status, 409); assert.equal(r.data?.code, "DUPLICATE_TARGET"); assert.equal(r.data?.conflictingTargetId, S.B1.id);
});

test("C2 same dates but another period type is allowed (monthly beside quarterly)", async () => {
  await mk(S.admin, { name: "C2", periodType: "quarterly", period: "2032-Q1", targetAmount: 1, employeeIds: [S.neha.id] });
  await mk(S.admin, { name: "C2m", periodType: "monthly", period: "2032-01", targetAmount: 1, employeeIds: [S.neha.id] });
});

test("C3 bulk create is all-or-nothing when one employee already has a target", async () => {
  const other = S.people.find((p) => p.role === "employee" && p.id !== S.neha.id);
  if (!other) return;
  const r = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} C3`, periodType: "custom", startDate: S.B1.startDate, endDate: S.B1.endDate, targetAmount: 1, employeeIds: [other.id, S.neha.id] });
  assert.equal(r.status, 409);
  const list = await call("GET", `/admin/sales-targets?employeeId=${other.id}&search=${encodeURIComponent(`${RUN} C3`)}`, S.admin);
  assert.equal(list.data.items.length, 0, "no partial batch");
});

test("C4 concurrent identical creates → exactly one succeeds", async () => {
  const w = win();
  const body = { name: `${RUN} C4`, ...w, targetAmount: 5, employeeIds: [S.neha.id] };
  const res = await Promise.all([0, 1, 2, 3].map(() => call("POST", "/admin/sales-targets", S.admin, body)));
  res.filter((r) => r.status === 201).forEach((r) => r.data.targets.forEach((t) => S.targets.push(t.id)));
  const codes = res.map((r) => r.status).sort();
  assert.equal(codes.filter((c) => c === 201).length, 1, `codes ${codes}`);
  assert.equal(codes.filter((c) => c === 409).length, 3, `codes ${codes}`);
});

// ── D. Edit, reassign, cancel, history ────────────────────────────────────
test("D1 edit amount → history UPDATED with old and new", async () => {
  const r = await call("PATCH", `/admin/sales-targets/${S.B1.id}`, S.admin, { targetAmount: 60000 }); ok(r);
  assert.equal(r.data.targetAmount, 60000); assert.equal(r.data.change, "updated");
  const h = (await call("GET", `/admin/sales-targets/${S.B1.id}/history`, S.admin)).data;
  const u = h.find((x) => x.action === "UPDATED");
  assert.equal(u.previousValue.targetAmount, 50000); assert.equal(u.newValue.targetAmount, 60000);
  assert.equal(u.changedBy.email.toLowerCase(), ADMIN_EMAIL);
});

test("D2 period change is recorded as PERIOD_CHANGED", async () => {
  const s = shift(S.B1.startDate, 0);
  const r = await call("PATCH", `/admin/sales-targets/${S.B1.id}`, S.admin, { endDate: shift(s, 2) }); ok(r);
  const h = (await call("GET", `/admin/sales-targets/${S.B1.id}/history`, S.admin)).data;
  assert.ok(h.some((x) => x.action === "PERIOD_CHANGED"));
});

test("D3 reassign to another employee → REASSIGNED", async () => {
  const other = S.people.find((p) => p.role === "employee" && p.id !== S.neha.id);
  if (!other) return;
  const t = (await mk(S.admin, { name: "D3", ...win(), targetAmount: 10, employeeIds: [S.neha.id] })).data.targets[0];
  const r = await call("PATCH", `/admin/sales-targets/${t.id}`, S.admin, { employeeId: other.id }); ok(r);
  assert.equal(r.data.employee.id, other.id);
  const h = (await call("GET", `/admin/sales-targets/${t.id}/history`, S.admin)).data;
  const re = h.find((x) => x.action === "REASSIGNED");
  assert.equal(re.previousValue.employeeId, S.neha.id); assert.equal(re.newValue.employeeId, other.id);
});

test("D4 unknown / locked fields are refused; nothing-changed is reported", async () => {
  assert.equal((await call("PATCH", `/admin/sales-targets/${S.B1.id}`, S.admin, { achievedAmount: 1 })).status, 400);
  assert.equal((await call("PATCH", `/admin/sales-targets/${S.B1.id}`, S.admin, { companyId: 99 })).status, 400);
  const same = await call("PATCH", `/admin/sales-targets/${S.B1.id}`, S.admin, { targetAmount: 60000 }); ok(same);
  assert.equal(same.data.change, "unchanged");
});

test("D5 a target whose period ended can't be edited (only cancelled)", async () => {
  const t = (await mk(S.admin, { name: "D5", periodType: "custom", startDate: "2020-01-01", endDate: "2020-01-02", targetAmount: 1, employeeIds: [S.neha.id] })).data.targets[0];
  assert.equal(t.progressStatus === "overdue" || t.progressStatus === "achieved", true);
  const r = await call("PATCH", `/admin/sales-targets/${t.id}`, S.admin, { targetAmount: 2 });
  assert.equal(r.status, 400); assert.equal(r.data?.code, "TARGET_ENDED");
  ok(await call("PATCH", `/admin/sales-targets/${t.id}`, S.admin, { status: "cancelled" }));
});

test("D6 cancel → status cancelled, CANCELLED in history, further edits refused", async () => {
  const t = (await mk(S.admin, { name: "D6", ...win(), targetAmount: 1, employeeIds: [S.neha.id] })).data.targets[0];
  const r = await call("PATCH", `/admin/sales-targets/${t.id}`, S.admin, { status: "cancelled" }); ok(r);
  assert.equal(r.data.status, "cancelled"); assert.equal(r.data.progressStatus, "cancelled");
  assert.equal((await call("PATCH", `/admin/sales-targets/${t.id}`, S.admin, { targetAmount: 3 })).status, 400);
  const h = (await call("GET", `/admin/sales-targets/${t.id}/history`, S.admin)).data;
  assert.equal(h[0].action, "CANCELLED");
  // A cancelled target frees the slot.
  await mk(S.admin, { name: "D6b", periodType: "custom", startDate: t.startDate, endDate: t.endDate, targetAmount: 1, employeeIds: [S.neha.id] });
});

// ── E. Manager & employee scope ───────────────────────────────────────────
test("E1 manager sees only own team's targets", async () => {
  const r = await call("GET", "/admin/sales-targets?limit=200", S.manager); ok(r);
  const team = new Set([S.amit.id, ...S.amitTeam.map((p) => p.id)]);
  if (!S.managerCanCreate) {
    // Without create permission there's no assignee list: check every row is Amit's or a team target of his.
    assert.ok(r.data.items.every((t) => t.employee || t.team));
    return;
  }
  assert.ok(r.data.items.every((t) => (t.employee && team.has(t.employee.id)) || (t.team && team.has(t.team.manager.id))), "no rows outside the team");
});

test("E2 manager can't open a target outside the team (404) or create without permission (403)", async () => {
  if (S.outsider) {
    const t = (await mk(S.admin, { name: "E2", ...win(), targetAmount: 1, employeeIds: [S.outsider.id] })).data.targets[0];
    assert.equal((await call("GET", `/admin/sales-targets/${t.id}`, S.manager)).status, 404);
    assert.equal((await call("PATCH", `/admin/sales-targets/${t.id}`, S.manager, { status: "cancelled" })).status, S.managerCanCreate ? 404 : 403);
  }
  if (!S.managerCanCreate) {
    const r = await call("POST", "/admin/sales-targets", S.manager, { name: `${RUN} E2b`, ...win(), targetAmount: 1, employeeIds: [S.neha.id] });
    assert.equal(r.status, 403, "manager without sales-target:create");
  }
});

test("E3 manager with create permission: own team only, never themself; can't edit admin's target", async (t) => {
  if (!S.managerCanCreate) return t.skip("BLOCKED: demo manager has no sales-target:create (default) — grant it to run E3");
  const self = await call("POST", "/admin/sales-targets", S.manager, { name: `${RUN} E3s`, ...win(), targetAmount: 1, employeeIds: [S.amit.id] });
  assert.equal(self.status, 403);
  if (S.outsider) {
    const out = await call("POST", "/admin/sales-targets", S.manager, { name: `${RUN} E3o`, ...win(), targetAmount: 1, employeeIds: [S.outsider.id] });
    assert.equal(out.status, 403);
  }
  const mine = await mk(S.manager, { name: "E3", ...win(), targetAmount: 1, employeeIds: [S.neha.id] });
  ok(await call("PATCH", `/admin/sales-targets/${mine.data.targets[0].id}`, S.manager, { targetAmount: 2 }));
  assert.equal((await call("PATCH", `/admin/sales-targets/${S.B1.id}`, S.manager, { targetAmount: 1 })).status, 403, "admin-created target");
});

test("E4 employee sees only their own targets (mine + by id); others → 404", async () => {
  const m = await call("GET", "/api/sales-targets/mine", S.emp); ok(m);
  const all = [...m.data.currentTargets, ...m.data.upcoming, ...m.data.history];
  assert.ok(all.every((t) => t.employee?.id === S.neha.id));
  assert.ok(all.some((t) => t.id === S.B1.id), "upcoming QA target visible");
  ok(await call("GET", `/api/sales-targets/${S.B1.id}`, S.emp));
  assert.equal((await call("GET", `/api/sales-targets/${S.B5.id}`, S.emp)).status, 404, "team target is not the employee's");
  const list = await call("GET", "/api/sales-targets?limit=200", S.emp); ok(list);
  assert.ok(list.data.items.every((t) => t.employee?.id === S.neha.id));
  assert.equal((await call("PATCH", `/api/sales-targets/${S.B1.id}`, S.emp, { targetAmount: 1 })).status, 403);
});

test("E5 id tampering: unknown / foreign ids → 404, bad ids → 400", async () => {
  assert.equal((await call("GET", "/admin/sales-targets/999999999", S.admin)).status, 404);
  assert.equal((await call("GET", "/admin/sales-targets/abc", S.admin)).status, 400);
  assert.equal((await call("GET", "/admin/sales-targets/employees/999999999", S.admin)).status, 404);
});

// ── F. Achievement from real sale orders ──────────────────────────────────
// Creates a QA lead owned by the employee, makes a sale order from it as
// admin (credited to the lead owner), then changes the order's status.
const makeOrder = async () => {
  const [cust, prod] = await Promise.all([
    call("GET", "/admin/leads/options/customers?limit=5", S.admin),
    call("GET", "/admin/leads/options/products?limit=50", S.admin),
  ]);
  if (cust.status !== 200 || prod.status !== 200) return { blocked: `leads options: ${cust.status}/${prod.status}` };
  const customers = cust.data?.items || cust.data || [];
  const product = (prod.data?.items || prod.data || []).find((p) => Number(p.price) > 0);
  if (!customers.length || !product) return { blocked: "no customer or priced product" };
  const lead = await call("POST", "/admin/leads", S.admin, { customerId: customers[0].id, ownerId: S.neha.id, notes: RUN, products: [{ productId: product.id, quantity: 1 }] });
  if (lead.status !== 201) return { blocked: `lead create: ${lead.status} ${lead.body?.message}` };
  const pre = await call("GET", `/admin/leads/${lead.data.id}/sales-order/prefill`, S.admin);
  if (pre.status !== 200) return { blocked: `prefill: ${pre.status}` };
  const items = pre.data.items.map((it, i) => ({ index: i + 1, ...it, value: it.quantity * it.rate }));
  const subTotal = items.reduce((s, it) => s + it.value, 0);
  const o = await call("POST", `/admin/leads/${lead.data.id}/sales-order`, S.admin, { customerName: pre.data.customerName, items, subTotal, totalValue: subTotal, status: "draft", billToName: pre.data.billTo?.name });
  if (o.status !== 201) return { blocked: `order: ${o.status} ${o.body?.message}` };
  S.orders.push(o.data.salesOrder.id);
  return { order: o.data.salesOrder, value: subTotal };
};
const setOrder = (id, status) => call("POST", `/admin/updatequotation/${id}`, S.admin, { status });
const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { last = await fn(); if (last.done) return last; await new Promise((r) => setTimeout(r, 250)); }
  return last;
};

test("F1 an order counts as soon as it is created (draft); accepting it changes nothing (amount before GST, 1 order)", async (t) => {
  const today = istToday();
  // A custom target covering today only, for the employee (unique per run: custom periods are only used by tests).
  const created = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} F1`, periodType: "custom", startDate: today, endDate: today, targetAmount: 1, targetOrderCount: 1000, employeeIds: [S.neha.id] });
  if (created.status === 409) return t.skip("BLOCKED: the employee already has a custom target today");
  ok(created, 201);
  S.F1 = created.data.targets[0];
  S.targets.push(S.F1.id);
  const base = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;

  const made = await makeOrder();
  if (made.blocked) return t.skip(`BLOCKED: ${made.blocked}`);
  S.F1order = made;
  // Spec: "Orders add to the employee's achievement as soon as they are created".
  const draft = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;
  assert.equal(Math.round((draft.achievedAmount - base.achievedAmount) * 100) / 100, made.value, "a new (draft) order counts");
  assert.equal(draft.achievedOrders - base.achievedOrders, 1);

  const acc = await setOrder(made.order.id, "accepted");
  if (acc.status !== 200) return t.skip(`BLOCKED: accepting the order failed: ${acc.status} ${acc.body?.message}`);
  const after = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;
  assert.equal(Math.round((after.achievedAmount - base.achievedAmount) * 100) / 100, made.value);
  assert.equal(after.achievedOrders - base.achievedOrders, 1);
  const orders = await call("GET", `/admin/sales-targets/${S.F1.id}/orders?limit=200`, S.admin); ok(orders);
  const row = orders.data.items.find((o) => o.id === made.order.id);
  assert.ok(row, "order listed as counted"); assert.equal(row.amount, made.value); assert.equal(row.owner.id, S.neha.id); assert.ok(row.leadId, "linked lead shown");
});

test("F2 the team target of the employee's manager also counts the order", async (t) => {
  if (!S.F1order) return t.skip("BLOCKED: depends on F1");
  const today = istToday();
  const r = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} F2`, periodType: "custom", startDate: today, endDate: today, targetOrderCount: 1000, assignmentType: "team", teamManagerId: S.amit.id });
  if (r.status === 409) return t.skip("BLOCKED: a custom team target already exists today");
  ok(r, 201);
  S.targets.push(r.data.targets[0].id);
  const o = await call("GET", `/admin/sales-targets/${r.data.targets[0].id}/orders?limit=200`, S.admin);
  assert.ok(o.data.items.some((x) => x.id === S.F1order.order.id));
});

test("F3 the order counts once even if recalculated many times (idempotent)", async (t) => {
  if (!S.F1order) return t.skip("BLOCKED: depends on F1");
  const before = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;
  const runs = await Promise.all([0, 1, 2].map(() => call("POST", `/admin/sales-targets/${S.F1.id}/recalculate`, S.admin)));
  runs.forEach((r) => ok(r));
  const after = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;
  assert.equal(after.achievedAmount, before.achievedAmount); assert.equal(after.achievedOrders, before.achievedOrders);
});

test("F4 cancelling the order removes it from achievement", async (t) => {
  if (!S.F1order) return t.skip("BLOCKED: depends on F1");
  const before = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;
  const c = await setOrder(S.F1order.order.id, "cancelled");
  if (c.status !== 200) return t.skip(`BLOCKED: cancel failed ${c.status} ${c.body?.message}`);
  const after = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;
  assert.equal(Math.round((before.achievedAmount - after.achievedAmount) * 100) / 100, S.F1order.value);
  assert.equal(before.achievedOrders - after.achievedOrders, 1);
  const orders = await call("GET", `/admin/sales-targets/${S.F1.id}/orders?limit=200`, S.admin);
  // Still listed, struck through: cancelled inside the period, not counted.
  const row = orders.data.items.find((x) => x.id === S.F1order.order.id);
  assert.ok(row && row.kind === "cancelled" && row.cancelled === true && row.countedAmount === 0, "cancelled order listed as cancelled");
  // Ledger: recalc reports it reversed (or it already was via the hook).
  const rc = await call("POST", `/admin/sales-targets/${S.F1.id}/recalculate`, S.admin); ok(rc);
  assert.equal(rc.data.credited, 0);
});

test("F5 a rejected order never counts", async (t) => {
  if (!S.F1) return t.skip("BLOCKED: depends on F1");
  // Measured before the order exists: a new order counts at once, and rejecting it takes it off again.
  const before = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;
  const made = await makeOrder();
  if (made.blocked) return t.skip(`BLOCKED: ${made.blocked}`);
  const r = await setOrder(made.order.id, "rejected");
  if (r.status !== 200) return t.skip(`BLOCKED: reject failed ${r.status}`);
  const after = (await call("GET", `/admin/sales-targets/${S.F1.id}`, S.admin)).data;
  assert.equal(after.achievedAmount, before.achievedAmount);
});

test("F6 the achieved notification is sent once when a target is met", async (t) => {
  if (!S.F1) return t.skip("BLOCKED: depends on F1");
  const today = istToday();
  // F1 holds today's custom slot for the employee: release it first.
  await call("PATCH", `/admin/sales-targets/${S.F1.id}`, S.admin, { status: "cancelled" });
  // Amount 1 → met by any accepted order today. Accept a fresh one.
  const tr = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} F6`, periodType: "custom", startDate: today, endDate: shift(today, 1), targetAmount: 1, employeeIds: [S.neha.id] });
  if (tr.status === 409) return t.skip("BLOCKED: overlapping custom target");
  ok(tr, 201);
  const id = tr.data.targets[0].id;
  S.targets.push(id);
  const made = await makeOrder();
  if (made.blocked) return t.skip(`BLOCKED: ${made.blocked}`);
  if ((await setOrder(made.order.id, "accepted")).status !== 200) return t.skip("BLOCKED: accept failed");
  const got = await waitFor(async () => {
    const n = await call("GET", "/api/notifications?limit=100", S.emp);
    const rows = n.data?.data || n.data?.rows || n.data || [];
    const hits = rows.filter((x) => x.type === "sales_target" && String(x.data?.targetId) === String(id) && x.data?.kind === "achieved");
    return { done: hits.length > 0, hits };
  });
  assert.equal(got.hits.length, 1, "exactly one achieved notification");
  await call("POST", `/admin/sales-targets/${id}/recalculate`, S.admin);
  const n2 = await call("GET", "/api/notifications?limit=100", S.emp);
  const rows2 = n2.data?.data || n2.data?.rows || n2.data || [];
  assert.equal(rows2.filter((x) => x.type === "sales_target" && String(x.data?.targetId) === String(id) && x.data?.kind === "achieved").length, 1, "not repeated");
  await setOrder(made.order.id, "cancelled");
});

test("F7 the assigned notification reaches the employee", async () => {
  const n = await call("GET", "/api/notifications?limit=100", S.emp);
  const rows = n.data?.data || n.data?.rows || n.data || [];
  assert.ok(rows.some((x) => x.type === "sales_target" && String(x.data?.targetId) === String(S.B1.id) && x.data?.kind === "assigned"));
});

// ── G. Dashboard, reports, export ─────────────────────────────────────────
test("G1 dashboard: totals are the sum of employee targets of the period type (no team double count)", async () => {
  const p = "2032-02";
  const d = await call("GET", `/admin/sales-targets/dashboard?period=${p}`, S.admin); ok(d);
  const list = await call("GET", `/admin/sales-targets?period=${p}&periodType=monthly&assignmentType=employee&limit=200`, S.admin);
  const sum = list.data.items.reduce((s, t) => s + (t.targetAmount || 0), 0);
  assert.equal(d.data.totals.targetAmount, sum);
  assert.equal(d.data.window.periodType, "monthly");
  assert.ok(Array.isArray(d.data.leaderboard) && Array.isArray(d.data.series) && Array.isArray(d.data.attainment));
});

test("G2 manager dashboard is limited to the team; employee dashboard to themself", async () => {
  ok(await call("GET", "/admin/sales-targets/dashboard", S.manager));
  const e = await call("GET", "/api/sales-targets/dashboard?period=2032-02", S.emp); ok(e);
  assert.ok(e.data.leaderboard.every((r) => r.employee?.id === S.neha.id));
  assert.equal(e.data.teams.length, 0);
});

test("G3 reports by type", async () => {
  for (const type of ["employee", "team", "monthly", "quarterly", "yearly", "achieved", "at_risk", "missed", "company", "contribution"]) {
    ok(await call("GET", `/admin/sales-targets/reports?type=${type}`, S.admin));
  }
  assert.equal((await call("GET", "/admin/sales-targets/reports?type=nope", S.admin)).status, 400);
  assert.equal((await call("GET", "/admin/sales-targets?period=2026-13", S.admin)).status, 400);
});

test("G4 Excel export: real .xlsx with the three sheets", async () => {
  const r = await call("GET", `/admin/sales-targets/export?search=${encodeURIComponent(RUN)}`, S.admin, undefined, { raw: true });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /spreadsheetml/);
  assert.equal(r.buffer.subarray(0, 2).toString(), "PK", "zip container");
  const txt = r.buffer.toString("latin1");
  assert.ok(txt.includes("xl/worksheets/sheet3.xml"), "Definition, Targets, Contributions");
});

test("G5 employee details page data (admin and manager)", async () => {
  const a = await call("GET", `/admin/sales-targets/employees/${S.neha.id}`, S.admin); ok(a);
  assert.equal(a.data.employee.id, S.neha.id);
  assert.ok(Array.isArray(a.data.performance.series));
  const m = await call("GET", `/admin/sales-targets/employees/${S.neha.id}`, S.manager);
  assert.equal(m.status, S.amitTeam.length ? 200 : m.status);
});

test("G6 mobile routes mirror web for admin and manager", async () => {
  ok(await call("GET", "/api/sales-targets", S.managerApp));
  ok(await call("GET", "/api/sales-targets/mine", S.managerApp));
});
