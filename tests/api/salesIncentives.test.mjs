// API tests for Sales Targets v2 + Incentives (migration 0077) — real HTTP
// against a running backend (npm run dev) with the demo accounts.
//
// Run:
//   ST_PASSWORD=... node --test --test-concurrency=1 tests/api/salesIncentives.test.mjs
// Env: API_BASE_URL (default http://localhost:4800), ST_PASSWORD (required),
//      ST_ADMIN_EMAIL / ST_MANAGER_EMAIL / ST_EMPLOYEE_EMAIL (demo defaults).
//
// Test data: targets "QA-INC-<run>…" are cancelled, QA sale orders are
// cancelled, incentive rules are cancelled. Incentive rows of the run can be
// removed afterwards with the cleanup SQL printed at the end (rule names
// start with QA-INC-). Passwords are never changed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.API_BASE_URL || "http://localhost:4800";
const PASSWORD = process.env.ST_PASSWORD;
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
const ok = (r, code = 200) => assert.equal(r.status, code, `${r.status} ${r.body?.message} ${JSON.stringify(r.data ?? {}).slice(0, 300)}`);
const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const RUN = `QA-INC-${Date.now().toString(36)}`;
const S = { targets: [], orders: [], rules: [] };
const keep = (r) => { if (r.status === 201) (r.data.targets || []).forEach((t) => S.targets.push(t.id)); return r; };
const waitFor = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { last = await fn(); if (last.done) return last; await new Promise((r) => setTimeout(r, 300)); }
  return last;
};

before(async () => {
  if (!PASSWORD) throw new Error("ST_PASSWORD env var is required");
  S.admin = await login("/admin/login", ADMIN_EMAIL);
  S.manager = await login("/admin/login", MANAGER_EMAIL);
  S.managerApp = await login("/api/login", MANAGER_EMAIL);
  S.emp = await login("/api/login", EMPLOYEE_EMAIL);
  const opts = await call("GET", "/admin/sales-targets/options/assignees", S.admin);
  ok(opts);
  S.neha = opts.data.employees.find((p) => p.email?.toLowerCase() === EMPLOYEE_EMAIL);
  S.amit = opts.data.employees.find((p) => p.email?.toLowerCase() === MANAGER_EMAIL);
  assert.ok(S.neha && S.amit, "demo employee and manager must be assignable");
  const prods = await call("GET", "/admin/sales-targets/options/products?limit=50", S.admin);
  ok(prods);
  S.products = prods.data.products;
  assert.ok(S.products.length >= 2, "the demo company needs at least 2 inventory items");
});

after(async () => {
  for (const id of S.rules) await call("POST", `/admin/incentives/rules/${id}/cancel`, S.admin, { reason: "QA cleanup" }).catch(() => {});
  for (const id of S.targets) await call("PATCH", `/admin/sales-targets/${id}`, S.admin, { status: "cancelled" }).catch(() => {});
  for (const id of S.orders) await call("POST", `/admin/updatequotation/${id}`, S.admin, { status: "cancelled" }).catch(() => {});
  if (S.restoreEligible !== undefined) await call("PATCH", `/admin/sales-targets/eligibility/${S.neha.id}`, S.admin, { isSalesEligible: S.restoreEligible }).catch(() => {});
  console.log(`# cleanup: rules ${S.rules.join(",") || "-"} | targets ${S.targets.length} | orders ${S.orders.join(",") || "-"} | run ${RUN}`);
});

// ── Access ───────────────────────────────────────────────────────────────
test("V1 access flags: incentives + bulk per role", async () => {
  const a = await call("GET", "/admin/sales-targets/access", S.admin); ok(a);
  assert.equal(a.data.canBulkAssign, true); assert.deepEqual(a.data.incentives, { view: true, viewTeam: true, manage: true });
  assert.ok(a.data.periodTypes.includes("half_yearly") && a.data.periodTypes.includes("annual") && a.data.periodTypes.includes("daily"));
  const m = await call("GET", "/api/sales-targets/access", S.managerApp); ok(m);
  assert.equal(m.data.incentives.view, true); assert.equal(m.data.incentives.viewTeam, true); assert.equal(m.data.incentives.manage, false); assert.equal(m.data.canBulkAssign, false);
  const e = await call("GET", "/api/sales-targets/access", S.emp); ok(e);
  assert.deepEqual(e.data.incentives, { view: true, viewTeam: false, manage: false }); assert.equal(e.data.canBulkAssign, false);
});

test("V2 product lookup: admin / manager yes, employee no", async () => {
  ok(await call("GET", "/api/sales-targets/options/products?search=a", S.managerApp));
  assert.equal((await call("GET", "/api/sales-targets/options/products", S.emp)).status, 403);
});

// ── Product targets, frequencies, lifecycle ──────────────────────────────
test("V3 product-wise targets: one per product (each), duplicates by product only", async () => {
  const [p1, p2] = S.products;
  const body = { name: `${RUN} V3`, periodType: "annual", period: "FY2031", employeeIds: [S.neha.id], scope: "product", productMode: "each", productIds: [p1.id, p2.id], targetAmount: 50000 };
  const r = keep(await call("POST", "/admin/sales-targets", S.admin, body)); ok(r, 201);
  assert.equal(r.data.created, 2);
  const t = r.data.targets[0];
  assert.equal(t.scope, "product"); assert.equal(t.products.length, 1); assert.equal(t.amountBasis, "net_pre_gst");
  assert.equal(t.periodLabel, "FY 2031-32 (Apr 2031–Mar 2032)"); assert.equal(t.lifecycleStatus, "UPCOMING"); assert.equal(t.outcome, "NOT_STARTED");
  assert.equal(t.pace.metric, "amount");
  // Same product again → 409; the overall target for the same period is fine.
  const dup = await call("POST", "/admin/sales-targets", S.admin, { ...body, productIds: [p1.id] });
  assert.equal(dup.status, 409); assert.equal(dup.data.code, "DUPLICATE_TARGET");
  ok(keep(await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} V3 overall`, periodType: "annual", period: "FY2031", employeeIds: [S.neha.id], targetAmount: 900000 })), 201);
  // Basket of both is a different product basis → allowed.
  ok(keep(await call("POST", "/admin/sales-targets", S.admin, { ...body, productMode: "basket" })), 201);
});

test("V4 quantity goals need products with one unit; overall + quantity → 400", async () => {
  const q = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} V4`, periodType: "half_yearly", period: "2031-H1", employeeIds: [S.neha.id], targetQuantity: 10 });
  assert.equal(q.status, 400); assert.equal(q.data.code, "QUANTITY_NEEDS_PRODUCTS");
  const p = S.products[0];
  const r = keep(await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} V4`, periodType: "half_yearly", period: "2031-H2", employeeIds: [S.neha.id], scope: "product", productIds: [p.id], targetQuantity: 12 }));
  ok(r, 201);
  const t = r.data.targets[0];
  assert.equal(t.targetType, "quantity"); assert.equal(t.targetQuantity, 12); assert.equal(t.startDate, "2031-10-01"); assert.equal(t.endDate, "2032-03-31");
  assert.equal(t.pace.metric, "quantity");
});

test("V5 daily and several periods in one request; unknown product → 400", async () => {
  const r = keep(await call("POST", "/admin/sales-targets", S.admin, {
    name: `${RUN} V5`, employeeIds: [S.neha.id],
    periods: [{ periodType: "daily", period: "2031-06-02", targetAmount: 1000 }, { periodType: "daily", period: "2031-06-03", targetOrderCount: 2 }],
  }));
  ok(r, 201); assert.equal(r.data.created, 2);
  const bad = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} V5b`, periodType: "daily", period: "2031-06-04", employeeIds: [S.neha.id], scope: "product", productIds: [99999999], targetAmount: 5 });
  assert.equal(bad.status, 400); assert.equal(bad.data.code, "UNKNOWN_PRODUCT");
});

// ── Bulk ─────────────────────────────────────────────────────────────────
test("V6 bulk preview / atomic / valid_only / idempotent replay / key reuse", async () => {
  const rows = [
    { rowRef: "A2", email: EMPLOYEE_EMAIL, name: `${RUN} bulk`, periodType: "monthly", period: "2031-07", targetAmount: 20000 },
    { rowRef: "A3", email: "nobody@nowhere.invalid", name: `${RUN} bulk`, periodType: "monthly", period: "2031-07", targetAmount: 20000 },
    { rowRef: "A4", email: EMPLOYEE_EMAIL, name: `${RUN} bulk`, periodType: "monthly", period: "2031-07", targetAmount: 1 }, // same as A2 → in-file duplicate
  ];
  const pv = await call("POST", "/admin/sales-targets/bulk/preview", S.admin, { rows }); ok(pv);
  assert.deepEqual(pv.data.rows.map((r) => r.status), ["valid", "error", "error"]);
  assert.equal(pv.data.rows[1].error.code, "UNKNOWN_PERSON"); assert.equal(pv.data.rows[2].error.code, "DUPLICATE_IN_REQUEST");

  const key = `${RUN}-bulk`;
  const atomic = await call("POST", "/admin/sales-targets/bulk/commit", S.admin, { idempotencyKey: `${key}-a`, mode: "atomic", rows });
  assert.equal(atomic.status, 400); assert.equal(atomic.data.code, "BULK_ROWS_INVALID");

  const c = await call("POST", "/admin/sales-targets/bulk/commit", S.admin, { idempotencyKey: key, mode: "valid_only", rows }); ok(c, 201);
  assert.equal(c.data.summary.created, 1); assert.equal(c.data.summary.errors, 2);
  const created = c.data.rows[0].targets.map((t) => t.targetId);
  S.targets.push(...created);
  const again = await call("POST", "/admin/sales-targets/bulk/commit", S.admin, { idempotencyKey: key, mode: "valid_only", rows }); ok(again);
  assert.equal(again.data.replayed, true); assert.deepEqual(again.data.rows[0].targets.map((t) => t.targetId), created);
  const reuse = await call("POST", "/admin/sales-targets/bulk/commit", S.admin, { idempotencyKey: key, mode: "valid_only", rows: rows.slice(0, 1) });
  assert.equal(reuse.status, 409); assert.equal(reuse.data.code, "IDEMPOTENCY_KEY_REUSED");
  ok(await call("GET", `/admin/sales-targets/bulk/${c.data.batchId}`, S.admin));
  assert.equal((await call("POST", "/api/sales-targets/bulk/preview", S.emp, { rows })).status, 403);
  assert.equal((await call("POST", "/api/sales-targets/bulk/preview", S.managerApp, { rows })).status, 403, "manager has no bulk_assign by default");
});

// ── Series, hierarchy, eligibility ───────────────────────────────────────
test("V7 achievement series for a target (daily buckets, planned line)", async () => {
  const id = S.targets[0];
  const r = await call("GET", `/api/sales-targets/${id}/series?granularity=monthly`, S.emp); ok(r);
  assert.equal(r.data.points.length, 12); assert.equal(r.data.points[11].plannedCumulativeAmount, 50000);
  assert.equal((await call("GET", `/api/sales-targets/${id}/series?granularity=hourly`, S.emp)).status, 400);
});

test("V8 hierarchy dashboard: admin all teams, manager own team, employee 403", async () => {
  const a = await call("GET", "/admin/sales-targets/dashboard/hierarchy?periodType=monthly", S.admin); ok(a);
  assert.ok(a.data.company); assert.ok(a.data.teams.some((t) => t.manager.user.id === S.amit.id));
  const m = await call("GET", "/api/sales-targets/dashboard/hierarchy?periodType=monthly", S.managerApp); ok(m);
  assert.equal(m.data.company, null); assert.equal(m.data.teams.length, 1); assert.equal(m.data.teams[0].manager.user.id, S.amit.id);
  assert.equal((await call("GET", "/api/sales-targets/dashboard/hierarchy", S.emp)).status, 403);
});

test("V9 sales eligibility: admin toggles, ineligible people get no new target", async () => {
  const l = await call("GET", "/admin/sales-targets/eligibility", S.admin); ok(l);
  const me = l.data.people.find((p) => p.id === S.neha.id);
  assert.equal(me.isSalesEligible, true);
  S.restoreEligible = true;
  assert.equal((await call("PATCH", `/api/sales-targets/eligibility/${S.neha.id}`, S.managerApp, { isSalesEligible: false })).status, 403);
  ok(await call("PATCH", `/admin/sales-targets/eligibility/${S.neha.id}`, S.admin, { isSalesEligible: false }));
  const r = await call("POST", "/admin/sales-targets", S.admin, { name: `${RUN} V9`, periodType: "monthly", period: "2031-08", employeeIds: [S.neha.id], targetAmount: 5 });
  assert.equal(r.status, 400); assert.equal(r.data.code, "NOT_SALES_ELIGIBLE");
  ok(await call("PATCH", `/admin/sales-targets/eligibility/${S.neha.id}`, S.admin, { isSalesEligible: true }));
  S.restoreEligible = undefined;
});

// ── Incentive rules ──────────────────────────────────────────────────────
const challenge = (extra = {}) => ({
  kind: "challenge", name: `${RUN} challenge`, date: istToday(), windowMode: "from_launch",
  conditions: { minNetAmount: 100000 }, reward: { type: "percent", percent: 10 }, employeeIds: [S.neha.id], ...extra,
});

test("V10 rules: only incentive:manage creates; preview; draft edit; publish freezes", async () => {
  assert.equal((await call("POST", "/api/incentives/rules", S.emp, challenge())).status, 403);
  assert.equal((await call("POST", "/api/incentives/rules", S.managerApp, challenge())).status, 403);
  const pv = await call("POST", "/admin/incentives/rules/preview", S.admin, challenge()); ok(pv);
  assert.match(pv.data.summary, /₹1,00,000/); assert.equal(pv.data.recipientCount, 1);
  const bad = await call("POST", "/admin/incentives/rules", S.admin, challenge({ conditions: { minUnits: 5 } }));
  assert.equal(bad.status, 400); assert.equal(bad.data.code, "QUANTITY_NEEDS_PRODUCTS");

  const c = await call("POST", "/admin/incentives/rules", S.admin, challenge()); ok(c, 201);
  S.rules.push(c.data.id);
  assert.equal(c.data.status, "draft"); assert.equal(c.data.lifecycleStatus, "DRAFT");
  ok(await call("PATCH", `/admin/incentives/rules/${c.data.id}`, S.admin, { name: `${RUN} challenge (edited)` }));
  assert.equal((await call("GET", "/api/incentives/rules", S.emp)).data.rules.some((r) => r.id === c.data.id), false, "employees never see drafts");
  const p = await call("POST", `/admin/incentives/rules/${c.data.id}/publish`, S.admin); ok(p);
  assert.equal(p.data.status, "published"); assert.equal(p.data.version, 1); assert.equal(p.data.window.final, true);
  const frozen = await call("PATCH", `/admin/incentives/rules/${c.data.id}`, S.admin, { reward: { type: "fixed", amount: 1 } });
  assert.equal(frozen.status, 409); assert.equal(frozen.data.code, "RULE_FROZEN");
  S.rule = p.data;
});

// Sale orders for Neha made through the lead flow (same as the target suite).
const makeOrder = async (net) => {
  const cust = await call("GET", "/admin/leads/options/customers?limit=5", S.admin);
  const customers = cust.data?.items || cust.data || [];
  const product = S.products.find((p) => p.rate > 0) || S.products[0];
  if (!customers.length) return { blocked: "no customer" };
  const lead = await call("POST", "/admin/leads", S.admin, { customerId: customers[0].id, ownerId: S.neha.id, notes: RUN, products: [{ productId: product.id, quantity: 1 }] });
  if (lead.status !== 201) return { blocked: `lead: ${lead.status} ${lead.body?.message}` };
  const pre = await call("GET", `/admin/leads/${lead.data.id}/sales-order/prefill`, S.admin);
  if (pre.status !== 200 || !pre.data.items.length) return { blocked: `prefill: ${pre.status}` };
  // One line at the exact pre-GST value; GST 18% on top (must not count).
  const items = [{ ...pre.data.items[0], index: 1, quantity: 1, rate: net, value: net, gst: 18, allowOutOfStock: true }];
  const igst = Math.round(net * 18) / 100;
  const o = await call("POST", `/admin/leads/${lead.data.id}/sales-order`, S.admin, {
    customerName: pre.data.customerName, items, subTotal: net, igst, totalValue: net + igst, status: "draft", billToName: pre.data.billTo?.name,
  });
  if (o.status !== 201) return { blocked: `order: ${o.status} ${o.body?.message}` };
  S.orders.push(o.data.salesOrder.id);
  return { id: o.data.salesOrder.id };
};
const myOn = async (ruleId) => (await call("GET", `/api/incentives/rules/${ruleId}`, S.emp)).data?.progress?.[0];

test("V11 ₹1L / 10% challenge: 60k → 0, +40k → ₹10,000, cancel 40k → back to 0 (reversal)", async (t) => {
  if (!S.rule) return t.skip("needs V10");
  const a = await makeOrder(60000);
  if (a.blocked) return t.skip(`BLOCKED: ${a.blocked}`);
  let p = await waitFor(async () => { const x = await myOn(S.rule.id); return { done: x?.netSales === 60000, x }; });
  assert.equal(p.x.netSales, 60000, "GST is not counted"); assert.equal(p.x.earned, 0); assert.equal(p.x.remainingToQualify.netAmount, 40000);

  const b = await makeOrder(40000);
  if (b.blocked) return t.skip(`BLOCKED: ${b.blocked}`);
  p = await waitFor(async () => { const x = await myOn(S.rule.id); return { done: x?.earned === 10000, x }; });
  assert.equal(p.x.earned, 10000); assert.equal(p.x.qualified, true);

  ok(await call("POST", `/admin/updatequotation/${b.id}`, S.admin, { status: "cancelled" }));
  p = await waitFor(async () => { const x = await myOn(S.rule.id); return { done: x?.earned === 0, x }; });
  assert.equal(p.x.earned, 0); assert.equal(p.x.netSales, 60000);

  const st = await call("GET", `/api/incentives/statement?month=${istToday().slice(0, 7)}`, S.emp); ok(st);
  const mine = st.data.entries.filter((e) => e.ruleId === S.rule.id);
  assert.deepEqual(mine.map((e) => [e.kind, e.amount]), [["earning", 10000], ["reversal", -10000]]);
  assert.equal(mine.reduce((s, e) => s + e.amount, 0), 0);
});

test("V12 statements: employee own only; manager team; finalising the open month refused", async () => {
  assert.equal((await call("GET", `/api/incentives/statement?userId=${S.amit.id}`, S.emp)).status, 403);
  assert.equal((await call("GET", "/api/incentives/statements", S.emp)).status, 403);
  ok(await call("GET", `/api/incentives/statement?userId=${S.neha.id}`, S.managerApp));
  ok(await call("GET", "/api/incentives/statements", S.managerApp));
  ok(await call("GET", "/api/incentives/mine", S.emp));
  const fin = await call("POST", `/admin/incentives/months/${istToday().slice(0, 7)}/finalize`, S.admin);
  assert.equal(fin.status, 400); assert.equal(fin.data.code, "MONTH_NOT_ENDED");
  assert.equal((await call("POST", "/api/incentives/months/2020-01/finalize", S.managerApp)).status, 403);
});

test("V13 cancelling a published rule reverses what it paid", async (t) => {
  const r = await call("POST", "/admin/incentives/rules", S.admin, challenge({ name: `${RUN} fixed`, windowMode: "full_period", conditions: { minOrders: 1 }, reward: { type: "fixed", amount: 500 }, publish: true }));
  ok(r, 201);
  S.rules.push(r.data.id);
  const p = await waitFor(async () => { const x = await myOn(r.data.id); return { done: x !== undefined, x }; });
  if (!p.x || p.x.orders < 1) return t.skip("Neha has no live order today for a minOrders rule");
  assert.equal(p.x.earned, 500);
  ok(await call("POST", `/admin/incentives/rules/${r.data.id}/cancel`, S.admin, { reason: "QA" }));
  const after = await myOn(r.data.id);
  assert.equal(after.earned, 0);
  S.rules = S.rules.filter((id) => id !== r.data.id);
});
