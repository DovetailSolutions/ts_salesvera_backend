// End-to-end achievement flow for Sales Targets — how achievement is added
// when the ADMIN sets a target (for an employee, for a manager, for a team)
// and when a MANAGER sets targets for their own employees (personal targets
// and a split team target). Real HTTP against a running backend.
//
// Run:
//   ST_PASSWORD=... node --test --test-concurrency=1 tests/api/salesTargetAchievement.test.mjs
// Env: API_BASE_URL (default http://localhost:4800), ST_PASSWORD (required),
//      ST_ADMIN_EMAIL / ST_MANAGER_EMAIL / ST_EMPLOYEE_EMAIL (demo accounts).
//
// Rules checked (see docs/sales-target-achievement-test-cases.md):
//   • A sale order counts for the person who OWNS it (the lead owner), as soon
//     as it is created, at its amount before GST; 1 order = 1 order.
//   • A personal target counts only its own person's orders — a manager's
//     personal target does NOT count the team's orders.
//   • A team target counts every order of the manager and everyone reporting to them.
//   • A team split share is a personal target of the member: it counts that
//     member's orders only; the team target still counts the whole team.
//   • Cancelling an order takes it off every target again. Leads never count.
//   • Same rules whoever set the target (admin or manager).
//
// Test data: targets are named "QA-ACH-<run>…" and are cancelled at the end;
// QA sale orders are cancelled at the end; QA leads (notes = run id) still
// open at the end are marked "lost" so they never block a later lead. Passwords are never changed. Notifications for the new
// targets are sent to the demo accounts as usual.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.API_BASE_URL || "http://localhost:4800";
const PASSWORD = process.env.ST_PASSWORD || process.env.LEADS_PASSWORD;
const ADMIN_EMAIL = process.env.ST_ADMIN_EMAIL || "admin@salesverademo.com";
const MANAGER_EMAIL = process.env.ST_MANAGER_EMAIL || "manager@salesverademo.com";
const EMPLOYEE_EMAIL = process.env.ST_EMPLOYEE_EMAIL || "employee@salesverademo.com";

const call = async (method, path, token, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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
const ok = (r, code = 200) => assert.equal(r.status, code, `${r.status} ${r.body?.message} ${JSON.stringify(r.data ?? {}).slice(0, 200)}`);
const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const r2 = (n) => Math.round(n * 100) / 100;

const RUN = `QA-ACH-${Date.now().toString(36)}`;
const S = { targets: [], orders: [], leads: [] };
const today = istToday();
const day = { periodType: "custom", startDate: today, endDate: today };

// ── helpers ────────────────────────────────────────────────────────────────
/** Create targets; returns the created rows. Every id is cancelled in after(). */
const mk = async (token, body, code = 201) => {
  const r = await call("POST", "/admin/sales-targets", token, { ...day, ...body, name: `${RUN} ${body.name}` });
  if (r.status === 201) r.data.targets.forEach((t) => S.targets.push(t.id));
  assert.equal(r.status, code, `create ${body.name}: ${r.status} ${r.body?.message}`);
  return r.data?.targets ?? [];
};
const cancelTarget = (id) => call("PATCH", `/admin/sales-targets/${id}`, S.admin, { status: "cancelled" });
const get = async (id, token = S.admin) => { const r = await call("GET", `/admin/sales-targets/${id}`, token); ok(r); return r.data; };
const snap = async (ids) => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await get(id)])));
/** Achievement change of each target since a snapshot. */
const delta = async (before) => Object.fromEntries(await Promise.all(Object.keys(before).map(async (id) => {
  const now = await get(id);
  return [id, { amount: r2(now.achievedAmount - before[id].achievedAmount), orders: now.achievedOrders - before[id].achievedOrders }];
})));
/** Wait until fn() returns truthy (achievement is recalculated right after the order is saved). */
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) { v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 250)); }
  return v;
};

let catalog;
/** A QA lead. One customer can have only one open lead per product and owner, so try the next customer on 409. */
const makeLead = async (ownerId) => {
  let r;
  for (let i = 0; i < catalog.customers.length; i++) {
    const customer = catalog.customers[catalog.next++ % catalog.customers.length];
    r = await call("POST", "/admin/leads", S.admin, { customerId: customer.id, ownerId, notes: RUN, products: [{ productId: catalog.product.id, quantity: 1 }] });
    if (r.status === 201) { S.leads.push(r.data.id); return r; }
    if (r.status !== 409) return r;
  }
  return r;
};
/** A sale order owned by `ownerId`: a QA lead for that owner, then an order from it (created by the admin). */
const makeOrder = async (ownerId, { gstRate = 0 } = {}) => {
  if (!catalog) {
    const [cust, prod] = await Promise.all([
      call("GET", "/admin/leads/options/customers?limit=20", S.admin),
      call("GET", "/admin/leads/options/products?limit=50", S.admin),
    ]);
    const customers = cust.data?.items || cust.data || [];
    const product = (prod.data?.items || prod.data || []).find((p) => Number(p.price) > 0);
    if (!customers.length || !product) return { blocked: "no customer or priced product" };
    catalog = { customers, product, next: 0 };
  }
  const lead = await makeLead(ownerId);
  if (lead.status !== 201) return { blocked: `lead: ${lead.status} ${lead.body?.message}` };
  const pre = await call("GET", `/admin/leads/${lead.data.id}/sales-order/prefill`, S.admin);
  if (pre.status !== 200) return { blocked: `prefill: ${pre.status}` };
  const items = pre.data.items.map((it, i) => ({ index: i + 1, ...it, value: it.quantity * it.rate }));
  const subTotal = r2(items.reduce((s, it) => s + it.value, 0));
  const totalValue = r2(subTotal * (1 + gstRate));
  const o = await call("POST", `/admin/leads/${lead.data.id}/sales-order`, S.admin, { customerName: pre.data.customerName, items, subTotal, totalValue, status: "draft", billToName: pre.data.billTo?.name });
  if (o.status !== 201) return { blocked: `order: ${o.status} ${o.body?.message}` };
  S.orders.push(o.data.salesOrder.id);
  return { id: o.data.salesOrder.id, value: subTotal, totalValue, leadId: lead.data.id };
};
const cancelOrder = (id) => call("POST", `/admin/updatequotation/${id}`, S.admin, { status: "cancelled" });
/** Make an order and wait until the given target has counted it. */
const orderCountedOn = async (ownerId, watchId, t, opts) => {
  const base = await get(watchId);
  const o = await makeOrder(ownerId, opts);
  if (o.blocked) { t.skip(`BLOCKED: ${o.blocked}`); return null; }
  await until(async () => (await get(watchId)).achievedOrders > base.achievedOrders);
  return o;
};

// ── setup / cleanup ────────────────────────────────────────────────────────
before(async () => {
  if (!PASSWORD) throw new Error("ST_PASSWORD env var is required");
  S.admin = await login("/admin/login", ADMIN_EMAIL);
  S.manager = await login("/admin/login", MANAGER_EMAIL);
  S.emp = await login("/api/login", EMPLOYEE_EMAIL);
  const opts = await call("GET", "/admin/sales-targets/options/assignees", S.admin); ok(opts);
  S.neha = opts.data.employees.find((p) => p.email?.toLowerCase() === EMPLOYEE_EMAIL);
  S.amit = opts.data.employees.find((p) => p.email?.toLowerCase() === MANAGER_EMAIL);
  assert.ok(S.neha && S.amit, "demo employee and manager must be assignable");
  // The manager needs create/update on sales targets for the manager flow:
  // grant only what is missing, take it back in after().
  const all = await call("GET", "/admin/permissions/all", S.admin);
  const perms = (all.data?.permissions || all.data || []).filter((p) => p.module === "sales-target");
  S.stPerm = Object.fromEntries(perms.map((p) => [p.action, p.id]));
  const pre = await call("GET", "/admin/sales-targets/access", S.manager);
  S.granted = [!pre.data?.canCreate && "create", !pre.data?.canUpdate && "update"].filter(Boolean);
  if (S.granted.length) {
    const g = await call("POST", "/admin/permissions/assign", S.admin, { targetUserId: S.amit.id, permissionIds: S.granted.map((a) => S.stPerm[a]) });
    assert.ok(g.status < 300, `grant: ${g.status} ${g.body?.message}`);
  }
  const mine = await call("GET", "/admin/sales-targets/options/assignees", S.manager); ok(mine);
  S.amitTeam = mine.data.employees;
  assert.ok(S.amitTeam.some((p) => p.id === S.neha.id), "the demo employee must report to the demo manager");
  S.teammate = S.amitTeam.find((p) => p.role === "employee" && p.id !== S.neha.id);
});

after(async () => {
  for (const id of S.orders) await cancelOrder(id).catch(() => {});
  for (const id of S.targets) await cancelTarget(id).catch(() => {});
  // QA leads still open (no order, or the order was cancelled) → lost, so they don't block later leads.
  for (const id of S.leads) {
    const l = await call("GET", `/admin/leads/${id}`, S.admin).catch(() => null);
    const st = l?.data?.status ?? l?.data?.lead?.status;
    if (["new", "contacted", "interested"].includes(st)) await call("POST", `/admin/leads/${id}/status`, S.admin, { status: "lost", note: "QA test lead" }).catch(() => {});
  }
  if (S.granted?.length) await call("DELETE", "/admin/permissions/revoke", S.admin, { targetUserId: S.amit.id, permissionIds: S.granted.map((a) => S.stPerm[a]) }).catch(() => {});
});

// ── A. Admin sets targets ──────────────────────────────────────────────────
test("A1 admin → employee: her order counts on her target (amount before GST, 1 order)", async (t) => {
  [S.A_neha] = await mk(S.admin, { name: "A employee", targetAmount: 100000, targetOrderCount: 10, employeeIds: [S.neha.id] });
  [S.A_amit] = await mk(S.admin, { name: "A manager personal", targetAmount: 100000, targetOrderCount: 10, employeeIds: [S.amit.id] });
  [S.A_team] = await mk(S.admin, { name: "A team", targetAmount: 500000, targetOrderCount: 50, assignmentType: "team", teamManagerId: S.amit.id });
  assert.equal(S.A_team.assignmentType, "team");
  const before = await snap([S.A_neha.id, S.A_amit.id, S.A_team.id]);
  const o = await orderCountedOn(S.neha.id, S.A_neha.id, t);
  if (!o) return;
  S.A_nehaOrder = o;
  const d = await delta(before);
  assert.deepEqual(d[S.A_neha.id], { amount: o.value, orders: 1 }, "employee's own target");
  S.A_afterNeha = d;
});

test("A2 admin → manager (personal): the team member's order does NOT count on the manager's personal target", async (t) => {
  if (!S.A_afterNeha) return t.skip("BLOCKED: depends on A1");
  assert.deepEqual(S.A_afterNeha[S.A_amit.id], { amount: 0, orders: 0 });
});

test("A3 admin → team: the team member's order counts on the manager's team target", async (t) => {
  if (!S.A_afterNeha) return t.skip("BLOCKED: depends on A1");
  assert.deepEqual(S.A_afterNeha[S.A_team.id], { amount: S.A_nehaOrder.value, orders: 1 });
});

test("A4 the manager's own order counts on his personal target and the team target, not on the employee's", async (t) => {
  if (!S.A_neha) return t.skip("BLOCKED: depends on A1");
  const before = await snap([S.A_neha.id, S.A_amit.id, S.A_team.id]);
  const o = await orderCountedOn(S.amit.id, S.A_amit.id, t);
  if (!o) return;
  S.A_amitOrder = o;
  const d = await delta(before);
  assert.deepEqual(d[S.A_amit.id], { amount: o.value, orders: 1 }, "manager personal");
  assert.deepEqual(d[S.A_team.id], { amount: o.value, orders: 1 }, "team");
  assert.deepEqual(d[S.A_neha.id], { amount: 0, orders: 0 }, "employee's target unchanged");
});

test("A5 GST is not counted: an order with 18% GST counts its pre-GST amount", async (t) => {
  if (!S.A_neha) return t.skip("BLOCKED: depends on A1");
  const before = await snap([S.A_neha.id]);
  const o = await orderCountedOn(S.neha.id, S.A_neha.id, t, { gstRate: 0.18 });
  if (!o) return;
  const d = await delta(before);
  assert.ok(o.totalValue > o.value, "order total includes GST");
  assert.deepEqual(d[S.A_neha.id], { amount: o.value, orders: 1 }, "pre-GST amount counted");
  S.A_gstOrder = o;
});

test("A6 the counted orders are listed on the target, with the owner", async (t) => {
  if (!S.A_nehaOrder) return t.skip("BLOCKED: depends on A1");
  const r = await call("GET", `/admin/sales-targets/${S.A_team.id}/orders?limit=200`, S.admin); ok(r);
  const ids = r.data.items.filter((x) => !x.cancelled).map((x) => x.id);
  assert.ok(ids.includes(S.A_nehaOrder.id), "employee's order on the team target");
  if (S.A_amitOrder) assert.ok(ids.includes(S.A_amitOrder.id), "manager's order on the team target");
  const own = await call("GET", `/admin/sales-targets/${S.A_neha.id}/orders?limit=200`, S.admin); ok(own);
  const row = own.data.items.find((x) => x.id === S.A_nehaOrder.id);
  assert.ok(row, "listed on the employee's target");
  assert.equal(row.owner.id, S.neha.id);
  assert.equal(row.amount, S.A_nehaOrder.value);
});

test("A7 the employee sees the same achievement on her app (/api/sales-targets/mine)", async (t) => {
  if (!S.A_nehaOrder) return t.skip("BLOCKED: depends on A1");
  const r = await call("GET", "/api/sales-targets/mine", S.emp); ok(r);
  const all = JSON.stringify(r.data);
  assert.ok(all.includes(`"id":${S.A_neha.id},`), "her target is in her list");
  const mineRow = (function find(x) {
    if (!x || typeof x !== "object") return null;
    if (x.id === S.A_neha.id && "achievedAmount" in x) return x;
    for (const v of Object.values(x)) { const f = find(v); if (f) return f; }
    return null;
  })(r.data);
  const admin = await get(S.A_neha.id);
  assert.equal(mineRow.achievedAmount, admin.achievedAmount);
  assert.equal(mineRow.achievedOrders, admin.achievedOrders);
});

test("A8 cancelling an order takes it off every target", async (t) => {
  if (!S.A_nehaOrder) return t.skip("BLOCKED: depends on A1");
  const before = await snap([S.A_neha.id, S.A_amit.id, S.A_team.id]);
  ok(await cancelOrder(S.A_nehaOrder.id));
  await until(async () => (await get(S.A_neha.id)).achievedOrders < before[S.A_neha.id].achievedOrders);
  const d = await delta(before);
  assert.deepEqual(d[S.A_neha.id], { amount: -S.A_nehaOrder.value, orders: -1 });
  assert.deepEqual(d[S.A_team.id], { amount: -S.A_nehaOrder.value, orders: -1 });
  assert.deepEqual(d[S.A_amit.id], { amount: 0, orders: 0 });
});

test("A9 a lead alone never counts", async (t) => {
  if (!S.A_neha || !catalog) return t.skip("BLOCKED: depends on A1");
  const before = await snap([S.A_neha.id, S.A_team.id]);
  ok(await makeLead(S.neha.id), 201);
  await new Promise((r) => setTimeout(r, 1000));
  const d = await delta(before);
  assert.deepEqual(d[S.A_neha.id], { amount: 0, orders: 0 });
  assert.deepEqual(d[S.A_team.id], { amount: 0, orders: 0 });
});

// ── M. Manager sets targets for his own employees ─────────────────────────
test("M1 manager → his employee: the employee's order counts; the manager's team target counts it too", async (t) => {
  // Free today's custom slots for a fresh run of the same flow.
  for (const x of [S.A_neha, S.A_amit, S.A_team]) if (x) ok(await cancelTarget(x.id));
  [S.M_neha] = await mk(S.manager, { name: "M employee", targetAmount: 80000, targetOrderCount: 8, employeeIds: [S.neha.id] });
  assert.equal(S.M_neha.employee.id, S.neha.id);
  [S.M_team] = await mk(S.manager, { name: "M team", targetAmount: 300000, targetOrderCount: 30, assignmentType: "team", teamManagerId: S.amit.id, distribution: "manager" });
  const before = await snap([S.M_neha.id, S.M_team.id]);
  const o = await orderCountedOn(S.neha.id, S.M_neha.id, t);
  if (!o) return;
  S.M_nehaOrder = o;
  const d = await delta(before);
  assert.deepEqual(d[S.M_neha.id], { amount: o.value, orders: 1 });
  assert.deepEqual(d[S.M_team.id], { amount: o.value, orders: 1 });
});

test("M2 the manager sees the achievement on targets he set; the employee can't change her target", async (t) => {
  if (!S.M_neha) return t.skip("BLOCKED: depends on M1");
  const seen = await call("GET", `/admin/sales-targets/${S.M_neha.id}`, S.manager); ok(seen);
  assert.equal(seen.data.achievedAmount, (await get(S.M_neha.id)).achievedAmount);
  const edit = await call("PATCH", `/api/sales-targets/${S.M_neha.id}`, S.emp, { targetAmount: 1 });
  assert.equal(edit.status, 403, "employee can't edit her own target");
});

test("M3 manager splits his team target (partial): the share counts only that member's orders", async (t) => {
  if (!S.M_team) return t.skip("BLOCKED: depends on M1");
  // Neha already has today's personal target from M1; the share is a personal target too, so free the slot.
  ok(await cancelTarget(S.M_neha.id));
  const alloc = [{ employeeId: S.neha.id, targetAmount: 50000, targetOrderCount: 5 }];
  const sp = await call("PUT", `/admin/sales-targets/${S.M_team.id}/split`, S.manager, { allocations: alloc });
  ok(sp);
  const team = await get(S.M_team.id, S.manager);
  assert.equal(team.split.splitState, "partial");
  const share = team.split.members.find((m) => m.user.id === S.neha.id)?.share;
  assert.ok(share?.targetId, "Neha has a share");
  S.targets.push(share.targetId);
  S.M_share = { id: share.targetId };
  // The share counts Neha's orders of its period — including the one from M1.
  if (S.M_nehaOrder) {
    const s = await until(async () => { const x = await get(share.targetId); return x.achievedOrders >= 1 && x; });
    assert.ok(s, "share picked up Neha's existing order");
  }
  const before = await snap([share.targetId, S.M_team.id]);
  const mine = await orderCountedOn(S.amit.id, S.M_team.id, t);
  if (!mine) return;
  const d = await delta(before);
  assert.deepEqual(d[share.targetId], { amount: 0, orders: 0 }, "manager's order not on Neha's share");
  assert.deepEqual(d[S.M_team.id], { amount: mine.value, orders: 1 }, "team target counts the manager's order");
});

test("M4 a teammate without a share still adds to the team target", async (t) => {
  if (!S.M_share || !S.teammate) return t.skip("BLOCKED: depends on M3 / no second team member");
  const before = await snap([S.M_share.id, S.M_team.id]);
  const o = await orderCountedOn(S.teammate.id, S.M_team.id, t);
  if (!o) return;
  const d = await delta(before);
  assert.deepEqual(d[S.M_team.id], { amount: o.value, orders: 1 });
  assert.deepEqual(d[S.M_share.id], { amount: 0, orders: 0 });
});

test("M5 cancelling the employee's order takes it off her share and the team target", async (t) => {
  if (!S.M_share || !S.M_nehaOrder) return t.skip("BLOCKED: depends on M1 / M3");
  const before = await snap([S.M_share.id, S.M_team.id]);
  ok(await cancelOrder(S.M_nehaOrder.id));
  await until(async () => (await get(S.M_share.id)).achievedOrders < before[S.M_share.id].achievedOrders);
  const d = await delta(before);
  assert.deepEqual(d[S.M_share.id], { amount: -S.M_nehaOrder.value, orders: -1 });
  assert.deepEqual(d[S.M_team.id], { amount: -S.M_nehaOrder.value, orders: -1 });
});

test("M6 a manager can't set a target for someone outside his team", async () => {
  const opts = await call("GET", "/admin/sales-targets/options/assignees", S.admin);
  const outsider = opts.data.employees.find((p) => p.role === "employee" && !S.amitTeam.some((m) => m.id === p.id));
  if (!outsider) return;
  const r = await call("POST", "/admin/sales-targets", S.manager, { ...day, name: `${RUN} M6`, targetAmount: 1000, employeeIds: [outsider.id] });
  if (r.status === 201) r.data.targets.forEach((x) => S.targets.push(x.id));
  assert.ok([400, 403].includes(r.status), `expected refusal, got ${r.status}`);
});
