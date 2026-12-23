// "Give part to employees": a manager passes part of their OWN target to
// members of their team (POST /sales-targets/:id/hand-off). Real HTTP.
//
// Run:
//   ST_PASSWORD=... node --test --test-concurrency=1 tests/api/salesTargetHandOff.test.mjs
// Env: API_BASE_URL (default http://localhost:4800), ST_PASSWORD (required),
//      ST_ADMIN_EMAIL / ST_MANAGER_EMAIL / ST_EMPLOYEE_EMAIL (demo accounts).
//
// Test data: targets "QA-HO-<run>…" (custom period = today) are cancelled at
// the end, with every target the hand-off created; the QA sale order is
// cancelled and its lead marked lost if still open.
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
const RUN = `QA-HO-${Date.now().toString(36)}`;
const today = istToday();
const day = { periodType: "custom", startDate: today, endDate: today };
const S = { targets: [], orders: [], leads: [] };
const get = async (id, token = S.admin) => { const r = await call("GET", `/admin/sales-targets/${id}`, token); ok(r); return r.data; };
const mk = async (token, body) => {
  const r = await call("POST", "/admin/sales-targets", token, { ...day, ...body, name: `${RUN} ${body.name}` });
  ok(r, 201);
  r.data.targets.forEach((t) => S.targets.push(t.id));
  return r.data.targets[0];
};
const handOff = (id, token, allocations) => call("POST", `/admin/sales-targets/${id}/hand-off`, token, { allocations });

before(async () => {
  if (!PASSWORD) throw new Error("ST_PASSWORD env var is required");
  S.admin = await login("/admin/login", ADMIN_EMAIL);
  S.manager = await login("/admin/login", MANAGER_EMAIL);
  S.emp = await login("/admin/login", EMPLOYEE_EMAIL);
  const opts = await call("GET", "/admin/sales-targets/options/assignees", S.admin); ok(opts);
  S.neha = opts.data.employees.find((p) => p.email?.toLowerCase() === EMPLOYEE_EMAIL);
  S.amit = opts.data.employees.find((p) => p.email?.toLowerCase() === MANAGER_EMAIL);
  // The manager needs sales-target:create to give targets: grant only if missing, revoke in after().
  const all = await call("GET", "/admin/permissions/all", S.admin);
  const perms = (all.data?.permissions || all.data || []).filter((p) => p.module === "sales-target");
  S.stPerm = Object.fromEntries(perms.map((p) => [p.action, p.id]));
  const pre = await call("GET", "/admin/sales-targets/access", S.manager);
  S.granted = [!pre.data?.canCreate && "create"].filter(Boolean);
  if (S.granted.length) ok(await call("POST", "/admin/permissions/assign", S.admin, { targetUserId: S.amit.id, permissionIds: S.granted.map((a) => S.stPerm[a]) }));
  const mine = await call("GET", "/admin/sales-targets/options/assignees", S.manager); ok(mine);
  S.team = mine.data.employees;
  S.teammate = S.team.find((p) => p.role === "employee" && p.id !== S.neha.id);
  S.outsider = opts.data.employees.find((p) => p.role === "employee" && !S.team.some((m) => m.id === p.id));
  // The admin sets Amit's own target: ₹1,00,000 and 10 orders, today.
  S.src = await mk(S.admin, { name: "Amit own", targetAmount: 100000, targetOrderCount: 10, employeeIds: [S.amit.id] });
});

after(async () => {
  for (const id of S.orders) await call("POST", `/admin/updatequotation/${id}`, S.admin, { status: "cancelled" }).catch(() => {});
  for (const id of S.targets) await call("PATCH", `/admin/sales-targets/${id}`, S.admin, { status: "cancelled" }).catch(() => {});
  for (const id of S.leads) {
    const l = await call("GET", `/admin/leads/${id}`, S.admin).catch(() => null);
    if (["new", "contacted", "interested"].includes(l?.data?.status)) await call("POST", `/admin/leads/${id}/status`, S.admin, { status: "lost", note: "QA test lead" }).catch(() => {});
  }
  if (S.granted?.length) await call("DELETE", "/admin/permissions/revoke", S.admin, { targetUserId: S.amit.id, permissionIds: S.granted.map((a) => S.stPerm[a]) }).catch(() => {});
});

test("H1 the manager can give part of his own target; options list his team and the limits", async () => {
  const d = await get(S.src.id, S.manager);
  assert.equal(d.permissions.canHandOff, true);
  const o = await call("GET", `/admin/sales-targets/${S.src.id}/hand-off`, S.manager); ok(o);
  assert.equal(o.data.canHandOff, true);
  assert.equal(o.data.maxAmount, 99999.99);
  assert.equal(o.data.maxOrders, 9);
  assert.ok(o.data.members.some((m) => m.user.id === S.neha.id), "Neha is offered");
  assert.ok(!o.data.members.some((m) => m.user.id === S.amit.id), "not himself");
});

test("H2 others can't: admin, employee and an outsider target are refused", async () => {
  assert.equal((await get(S.src.id, S.admin)).permissions.canHandOff, false, "admin doesn't get the button");
  const a = await handOff(S.src.id, S.admin, [{ employeeId: S.neha.id, targetAmount: 1000 }]);
  assert.equal(a.status, 403);
  const e = await handOff(S.src.id, S.emp, [{ employeeId: S.neha.id, targetAmount: 1000 }]);
  assert.ok([403, 404].includes(e.status), `employee: ${e.status}`);
});

test("H3 giving the whole target (or more) is refused — the manager keeps part of it", async () => {
  const r = await handOff(S.src.id, S.manager, [{ employeeId: S.neha.id, targetAmount: 100000, targetOrderCount: 1 }]);
  assert.equal(r.status, 400); assert.equal(r.data?.code, "HANDOFF_TOO_MUCH");
  const r2 = await handOff(S.src.id, S.manager, [{ employeeId: S.neha.id, targetAmount: 1000, targetOrderCount: 10 }]);
  assert.equal(r2.status, 400); assert.equal(r2.data?.code, "HANDOFF_TOO_MUCH");
  const src = await get(S.src.id);
  assert.equal(src.targetAmount, 100000, "nothing changed");
});

test("H4 someone outside his team is refused", async (t) => {
  if (!S.outsider) return t.skip("no employee outside the team");
  const r = await handOff(S.src.id, S.manager, [{ employeeId: S.outsider.id, targetAmount: 1000 }]);
  assert.equal(r.status, 403); assert.equal(r.data?.code, "ASSIGNEE_NOT_ALLOWED");
});

test("H5 give ₹30,000 + 3 orders to Neha and ₹20,000 + 2 to a teammate: they get targets, his goes down, total stays", async (t) => {
  if (!S.teammate) return t.skip("needs a second team member");
  const r = await handOff(S.src.id, S.manager, [
    { employeeId: S.neha.id, targetAmount: 30000, targetOrderCount: 3 },
    { employeeId: S.teammate.id, targetAmount: 20000, targetOrderCount: 2 },
  ]);
  ok(r);
  r.data.handOff.targets.forEach((x) => S.targets.push(x.targetId));
  assert.deepEqual(r.data.handOff.given, { amount: 50000, orders: 5 });
  const src = await get(S.src.id);
  assert.equal(src.targetAmount, 50000); assert.equal(src.targetOrderCount, 5);
  const neha = await get(r.data.handOff.targets.find((x) => x.employeeId === S.neha.id).targetId);
  assert.equal(neha.employee.id, S.neha.id);
  assert.equal(neha.targetAmount, 30000); assert.equal(neha.targetOrderCount, 3);
  assert.equal(neha.startDate, S.src.startDate); assert.equal(neha.endDate, S.src.endDate);
  assert.equal(neha.createdBy.id, S.amit.id, "given by the manager");
  assert.match(neha.description, /Given by/);
  const total = src.targetAmount + r.data.handOff.targets.reduce((s, x) => s + x.targetAmount, 0);
  assert.equal(total, 100000, "the total stays ₹1,00,000");
  S.nehaPart = neha;
  const h = await call("GET", `/admin/sales-targets/${S.src.id}/history`, S.admin); ok(h);
  const rows = h.data.items || h.data;
  const e = rows.find((x) => x.action === "HANDED_OFF");
  assert.ok(e, "audited on his target");
  assert.equal(e.previousValue.targetAmount, 100000); assert.equal(e.newValue.targetAmount, 50000);
  assert.equal(e.newValue.given.length, 2);
});

test("H6 a member who already has a target for this period can't get another one (409)", async (t) => {
  if (!S.nehaPart) return t.skip("depends on H5");
  const o = await call("GET", `/admin/sales-targets/${S.src.id}/hand-off`, S.manager); ok(o);
  assert.equal(o.data.members.find((m) => m.user.id === S.neha.id).existingTarget?.id, S.nehaPart.id, "shown as busy");
  const r = await handOff(S.src.id, S.manager, [{ employeeId: S.neha.id, targetAmount: 1000, targetOrderCount: 1 }]);
  assert.equal(r.status, 409); assert.equal(r.data?.code, "DUPLICATE_TARGET");
  assert.equal((await get(S.src.id)).targetAmount, 50000, "refused hand-off changed nothing");
});

test("H7 Neha's order counts on her part, not on the manager's target", async (t) => {
  if (!S.nehaPart) return t.skip("depends on H5");
  const [cust, prod] = await Promise.all([
    call("GET", "/admin/leads/options/customers?limit=20", S.admin),
    call("GET", "/admin/leads/options/products?limit=50", S.admin),
  ]);
  const customers = cust.data?.items || cust.data || [];
  const product = (prod.data?.items || prod.data || []).find((p) => Number(p.price) > 0);
  if (!customers.length || !product) return t.skip("no customer or priced product");
  let lead;
  for (const c of customers) {
    lead = await call("POST", "/admin/leads", S.admin, { customerId: c.id, ownerId: S.neha.id, notes: RUN, products: [{ productId: product.id, quantity: 1 }] });
    if (lead.status === 201) break;
  }
  if (lead.status !== 201) return t.skip(`lead: ${lead.status}`);
  S.leads.push(lead.data.id);
  const pre = await call("GET", `/admin/leads/${lead.data.id}/sales-order/prefill`, S.admin); ok(pre);
  const items = pre.data.items.map((it, i) => ({ index: i + 1, ...it, value: it.quantity * it.rate }));
  const subTotal = items.reduce((s, it) => s + it.value, 0);
  const before = { neha: await get(S.nehaPart.id), amit: await get(S.src.id) };
  const o = await call("POST", `/admin/leads/${lead.data.id}/sales-order`, S.admin, { customerName: pre.data.customerName, items, subTotal, totalValue: subTotal, status: "draft", billToName: pre.data.billTo?.name });
  ok(o, 201); S.orders.push(o.data.salesOrder.id);
  let neha;
  for (let i = 0; i < 20; i++) { neha = await get(S.nehaPart.id); if (neha.achievedOrders > before.neha.achievedOrders) break; await new Promise((r) => setTimeout(r, 250)); }
  const amit = await get(S.src.id);
  assert.equal(neha.achievedOrders - before.neha.achievedOrders, 1);
  assert.equal(Math.round((neha.achievedAmount - before.neha.achievedAmount) * 100) / 100, subTotal);
  assert.equal(amit.achievedOrders, before.amit.achievedOrders, "not on the manager's target");
});

test("H8 can't give part of a team target or an ended target", async () => {
  const team = await mk(S.admin, { name: "team", targetAmount: 50000, assignmentType: "team", teamManagerId: S.amit.id });
  const r = await handOff(team.id, S.manager, [{ employeeId: S.neha.id, targetAmount: 1000 }]);
  assert.equal(r.status, 403); assert.equal(r.data?.code, "HANDOFF_NOT_ALLOWED");
  const y = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const old = await mk(S.admin, { name: "ended", periodType: "custom", startDate: y, endDate: y, targetAmount: 50000, employeeIds: [S.amit.id] });
  const r2 = await handOff(old.id, S.manager, [{ employeeId: S.neha.id, targetAmount: 1000 }]);
  assert.equal(r2.status, 400); assert.equal(r2.data?.code, "HANDOFF_NOT_ALLOWED");
});
