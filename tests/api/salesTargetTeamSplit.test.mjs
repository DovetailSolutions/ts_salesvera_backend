// Manager sets a TEAM target for his own team — both split options, plus
// edge cases. Real HTTP, logged in as the demo manager.
//   "Divide equally"  (distribution: "equal")   every member gets an equal share now
//   "I'll decide"     (distribution: "manager") no shares; the manager splits it after saving
//
// Run:
//   ST_PASSWORD=... node --test --test-concurrency=1 tests/api/salesTargetTeamSplit.test.mjs
// Env: API_BASE_URL (default http://localhost:4800), ST_PASSWORD (required),
//      ST_ADMIN_EMAIL / ST_MANAGER_EMAIL / ST_EMPLOYEE_EMAIL (demo accounts).
//
// Test data: custom-period targets far in the future ("QA-TS-<run>…"), all
// cancelled at the end (cancelling a team target cancels its shares). Each
// equal split notifies every team member ("New Sales Target").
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
const login = async (email) => {
  const r = await call("POST", "/admin/login", null, { email, password: PASSWORD });
  const t = r.data?.accessToken || r.data?.token;
  if (!t) throw new Error(`login failed for ${email}: ${r.status} ${r.body?.message}`);
  return t;
};
const ok = (r, code = 200) => assert.equal(r.status, code, `${r.status} ${r.body?.message} ${JSON.stringify(r.data ?? {}).slice(0, 200)}`);
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const RUN = `QA-TS-${Date.now().toString(36)}`;
const S = { targets: [] };
let slot = 0;
// A fresh 2-day window per target (far future, so no real target overlaps).
const win = () => { slot += 1; const s = shift("2034-01-01", slot * 3 + (Date.now() % 97) * 30); return { periodType: "custom", startDate: s, endDate: shift(s, 1) }; };
const mkTeam = (body, token = S.manager) =>
  call("POST", "/admin/sales-targets", token, { ...win(), assignmentType: "team", teamManagerId: S.amit.id, ...body, name: `${RUN} ${body.name}` })
    .then((r) => { if (r.status === 201) r.data.targets.forEach((t) => S.targets.push(t.id)); return r; });
const detail = async (id, token = S.manager) => { const r = await call("GET", `/admin/sales-targets/${id}`, token); ok(r); return r.data; };
const split = (id, allocations, token = S.manager) => call("PUT", `/admin/sales-targets/${id}/split`, token, { allocations });
const sharesOf = (d) => d.split.members.filter((m) => m.share);
const sumAmount = (d) => Math.round(sharesOf(d).reduce((s, m) => s + (m.share.targetAmount ?? 0) * 100, 0)) / 100;
const sumOrders = (d) => sharesOf(d).reduce((s, m) => s + (m.share.targetOrderCount ?? 0), 0);

before(async () => {
  if (!PASSWORD) throw new Error("ST_PASSWORD env var is required");
  S.admin = await login(ADMIN_EMAIL);
  S.manager = await login(MANAGER_EMAIL);
  S.emp = await login(EMPLOYEE_EMAIL);
  const opts = await call("GET", "/admin/sales-targets/options/assignees", S.admin); ok(opts);
  S.neha = opts.data.employees.find((p) => p.email?.toLowerCase() === EMPLOYEE_EMAIL);
  S.amit = opts.data.employees.find((p) => p.email?.toLowerCase() === MANAGER_EMAIL);
  S.outsider = null;
  // Managers need create/update on sales targets: grant only what is missing, revoke in after().
  const all = await call("GET", "/admin/permissions/all", S.admin);
  const perms = (all.data?.permissions || all.data || []).filter((p) => p.module === "sales-target");
  S.stPerm = Object.fromEntries(perms.map((p) => [p.action, p.id]));
  const pre = await call("GET", "/admin/sales-targets/access", S.manager);
  S.granted = [!pre.data?.canCreate && "create", !pre.data?.canUpdate && "update"].filter(Boolean);
  if (S.granted.length) ok(await call("POST", "/admin/permissions/assign", S.admin, { targetUserId: S.amit.id, permissionIds: S.granted.map((a) => S.stPerm[a]) }));
  const mine = await call("GET", "/admin/sales-targets/options/assignees", S.manager); ok(mine);
  S.teamIds = mine.data.employees.map((p) => p.id);
  S.outsider = opts.data.employees.find((p) => p.role === "employee" && !S.teamIds.includes(p.id));
  S.otherManager = opts.data.employees.find((p) => p.role === "manager" && p.id !== S.amit.id && !S.teamIds.includes(p.id));
});

after(async () => {
  for (const id of S.targets) await call("PATCH", `/admin/sales-targets/${id}`, S.admin, { status: "cancelled" }).catch(() => {});
  if (S.granted?.length) await call("DELETE", "/admin/permissions/revoke", S.admin, { targetUserId: S.amit.id, permissionIds: S.granted.map((a) => S.stPerm[a]) }).catch(() => {});
});

// ── "Divide equally" ───────────────────────────────────────────────────────
test("E1 Divide equally: every team member gets a share at once; shares add up exactly to the team target", async () => {
  const r = await mkTeam({ name: "E1 equal", targetAmount: 100000, targetOrderCount: 84, distribution: "equal" });
  ok(r, 201);
  const d = await detail(r.data.targets[0].id);
  S.E1 = d;
  assert.equal(d.distribution, "equal");
  assert.equal(d.split.canSplit, false, "no manual split on an equal target");
  const n = d.split.members.length;
  assert.ok(n > 1, "team has members");
  assert.equal(sharesOf(d).length, n, "every member has a share");
  assert.equal(sumAmount(d), 100000, "amounts add up to the paisa");
  assert.equal(sumOrders(d), 84);
  assert.equal(d.split.splitState, "full");
  const amounts = sharesOf(d).map((m) => Math.round(m.share.targetAmount * 100));
  assert.ok(Math.max(...amounts) - Math.min(...amounts) <= 1, "shares differ by at most 1 paisa");
});

test("E2 the share shows on the member's own targets and says it belongs to the team target", async (t) => {
  if (!S.E1) return t.skip("depends on E1");
  const m = sharesOf(S.E1).find((x) => x.user.id === S.neha.id);
  if (!m) return t.skip("Neha is not in Amit's team");
  const share = await detail(m.share.targetId, S.admin);
  assert.equal(share.employee.id, S.neha.id);
  assert.equal(share.parentTarget?.id, S.E1.id);
  assert.equal(share.permissions.canEdit, false, "a share can't be edited on its own");
  const edit = await call("PATCH", `/admin/sales-targets/${m.share.targetId}`, S.manager, { targetAmount: 1 });
  assert.ok([400, 403].includes(edit.status), `editing a share: ${edit.status}`);
});

test("E3 editing the team target re-splits it equally", async (t) => {
  if (!S.E1) return t.skip("depends on E1");
  ok(await call("PATCH", `/admin/sales-targets/${S.E1.id}`, S.manager, { targetAmount: 50001, targetOrderCount: 42 }));
  const d = await detail(S.E1.id);
  assert.equal(sumAmount(d), 50001);
  assert.equal(sumOrders(d), 42);
  assert.equal(sharesOf(d).length, d.split.members.length);
});

test("E4 edge: fewer orders than members — nobody is given a 0 / 0 target", async () => {
  const r = await mkTeam({ name: "E4 equal few orders", targetOrderCount: 5, distribution: "equal" });
  ok(r, 201);
  const d = await detail(r.data.targets[0].id);
  assert.equal(sumOrders(d), 5, "the 5 orders are all given out");
  const empty = sharesOf(d).filter((m) => !(m.share.targetOrderCount > 0) && !(m.share.targetAmount > 0));
  assert.equal(empty.length, 0, `${empty.length} members got a share of 0 orders`);
});

test("E5 edge: a tiny amount (₹0.10) among many members — nobody is given ₹0", async () => {
  const r = await mkTeam({ name: "E5 equal tiny", targetAmount: 0.1, distribution: "equal" });
  ok(r, 201);
  const d = await detail(r.data.targets[0].id);
  assert.equal(sumAmount(d), 0.1);
  const zero = sharesOf(d).filter((m) => !(m.share.targetAmount > 0));
  assert.equal(zero.length, 0, `${zero.length} members got a ₹0 share`);
});

test("E6 edge: a member who already has a target in those dates blocks the equal split (409) and nothing is created", async (t) => {
  if (!S.teamIds.includes(S.neha.id)) return t.skip("Neha is not in Amit's team");
  const w = win();
  const own = await call("POST", "/admin/sales-targets", S.manager, { ...w, name: `${RUN} E6 own`, targetAmount: 1000, employeeIds: [S.neha.id] });
  ok(own, 201); S.targets.push(own.data.targets[0].id);
  const r = await call("POST", "/admin/sales-targets", S.manager, { ...w, name: `${RUN} E6 team`, assignmentType: "team", teamManagerId: S.amit.id, targetAmount: 100000, distribution: "equal" });
  if (r.status === 201) r.data.targets.forEach((x) => S.targets.push(x.id));
  assert.equal(r.status, 409); assert.equal(r.data?.code, "MEMBER_HAS_TARGET");
  const list = await call("GET", `/admin/sales-targets?search=${encodeURIComponent(`${RUN} E6 team`)}&limit=5`, S.admin);
  assert.equal((list.data?.items || []).length, 0, "the team target was not created either (all or nothing)");
});

test("E7 cancelling an equal team target cancels every share", async (t) => {
  if (!S.E1) return t.skip("depends on E1");
  const shareIds = sharesOf(await detail(S.E1.id)).map((m) => m.share.targetId);
  ok(await call("PATCH", `/admin/sales-targets/${S.E1.id}`, S.manager, { status: "cancelled" }));
  for (const id of shareIds.slice(0, 5)) assert.equal((await detail(id, S.admin)).status, "cancelled");
});

// ── "I'll decide" ──────────────────────────────────────────────────────────
test("M1 I'll decide: the team target is saved with no shares; the manager can split it", async () => {
  const r = await mkTeam({ name: "M1 manager", targetAmount: 100000, targetOrderCount: 10, distribution: "manager" });
  ok(r, 201);
  const d = await detail(r.data.targets[0].id);
  S.M1 = d;
  assert.equal(d.distribution, "manager");
  assert.equal(d.split.canSplit, true);
  assert.equal(d.split.splitState, "none");
  assert.equal(sharesOf(d).length, 0);
  assert.equal(d.split.remainingAmount, 100000);
});

test("M2 partial split saves (Neha ₹30,000 / 3); the rest stays with the team", async (t) => {
  if (!S.M1 || !S.teamIds.includes(S.neha.id)) return t.skip("depends on M1 / Neha in team");
  ok(await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: 30000, targetOrderCount: 3 }]));
  const d = await detail(S.M1.id);
  assert.equal(d.split.splitState, "partial");
  assert.equal(d.split.remainingAmount, 70000); assert.equal(d.split.remainingOrders, 7);
});

test("M3 full split saves; then changing it moves shares (old member dropped → cancelled)", async (t) => {
  if (!S.M1 || !S.teamIds.includes(S.neha.id)) return t.skip("depends on M1");
  const other = S.teamIds.find((id) => id !== S.neha.id);
  ok(await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: 60000, targetOrderCount: 6 }, { employeeId: other, targetAmount: 40000, targetOrderCount: 4 }]));
  let d = await detail(S.M1.id);
  assert.equal(d.split.splitState, "full");
  const nehaShare = sharesOf(d).find((m) => m.user.id === S.neha.id).share.targetId;
  ok(await split(S.M1.id, [{ employeeId: other, targetAmount: 100000, targetOrderCount: 10 }]));
  d = await detail(S.M1.id);
  assert.equal(sharesOf(d).length, 1);
  assert.equal((await detail(nehaShare, S.admin)).status, "cancelled", "Neha's old share is cancelled");
  S.M3other = other;
});

test("M4 edge: shares more than the target (amount or orders) are refused and nothing changes", async (t) => {
  if (!S.M1) return t.skip("depends on M1");
  const a = await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: 100000.01, targetOrderCount: 1 }]);
  assert.equal(a.status, 400); assert.equal(a.data?.code, "SPLIT_OVER_TARGET");
  const o = await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: 1, targetOrderCount: 11 }]);
  assert.equal(o.status, 400); assert.equal(o.data?.code, "SPLIT_OVER_TARGET");
  assert.equal((await detail(S.M1.id)).split.splitState, "full", "previous split kept");
});

test("M5 edge: bad input is refused — negative, decimal orders, same member twice, outsider", async (t) => {
  if (!S.M1) return t.skip("depends on M1");
  const neg = await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: -5 }]);
  assert.equal(neg.status, 400);
  const dec = await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: 10, targetOrderCount: 1.5 }]);
  assert.equal(dec.status, 400);
  const dup = await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: 10 }, { employeeId: S.neha.id, targetAmount: 10 }]);
  assert.equal(dup.status, 400); assert.equal(dup.data?.code, "DUPLICATE_MEMBER");
  if (S.outsider) {
    const out = await split(S.M1.id, [{ employeeId: S.outsider.id, targetAmount: 10 }]);
    assert.equal(out.status, 400); assert.equal(out.data?.code, "NOT_IN_TEAM");
  }
});

test("M6 edge: lowering the team target below the shares → shown as over; the manager must fix the split", async (t) => {
  if (!S.M1 || !S.M3other) return t.skip("depends on M3");
  ok(await call("PATCH", `/admin/sales-targets/${S.M1.id}`, S.manager, { targetAmount: 80000 }));
  const d = await detail(S.M1.id);
  assert.equal(sharesOf(d)[0].share.targetAmount, 100000, "shares keep their amounts");
  assert.equal(d.split.splitState, "over");
  assert.equal(d.split.remainingAmount, -20000);
  ok(await split(S.M1.id, [{ employeeId: S.M3other, targetAmount: 80000, targetOrderCount: 10 }]));
  assert.equal((await detail(S.M1.id)).split.splitState, "full");
});

test("M7 edge: clearing every share works (back to not split)", async (t) => {
  if (!S.M1) return t.skip("depends on M1");
  ok(await split(S.M1.id, []));
  const d = await detail(S.M1.id);
  assert.equal(d.split.splitState, "none");
  assert.equal(sharesOf(d).length, 0);
});

test("M8 who can split: the employee can't; the admin can", async (t) => {
  if (!S.M1) return t.skip("depends on M1");
  const e = await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: 10 }], S.emp);
  assert.ok([403, 404].includes(e.status), `employee: ${e.status}`);
  ok(await split(S.M1.id, [{ employeeId: S.neha.id, targetAmount: 10, targetOrderCount: 1 }], S.admin));
  ok(await split(S.M1.id, [], S.admin));
});

test("M9 edge: an ended 'I'll decide' target can't be split", async () => {
  const y = shift(istToday(), -3);
  const r = await call("POST", "/admin/sales-targets", S.admin, { periodType: "custom", startDate: y, endDate: shift(y, 1), name: `${RUN} M9 ended`, assignmentType: "team", teamManagerId: S.amit.id, targetAmount: 1000, distribution: "manager" });
  ok(r, 201); S.targets.push(r.data.targets[0].id);
  const d = await detail(r.data.targets[0].id);
  assert.equal(d.split.canSplit, false);
  const s = await split(d.id, [{ employeeId: S.neha.id, targetAmount: 10 }]);
  assert.ok(s.status >= 400, `split on ended target: ${s.status}`);
});

// ── Common edges ───────────────────────────────────────────────────────────
test("C1 a manager can't set a team target for a team outside his own", async (t) => {
  if (!S.otherManager) return t.skip("no other manager outside Amit's team");
  const r = await call("POST", "/admin/sales-targets", S.manager, { ...win(), name: `${RUN} C1`, assignmentType: "team", teamManagerId: S.otherManager.id, targetAmount: 1000, distribution: "equal" });
  if (r.status === 201) r.data.targets.forEach((x) => S.targets.push(x.id));
  assert.equal(r.status, 403);
});

test("C2 a wrong split option is refused", async () => {
  const r = await mkTeam({ name: "C2", targetAmount: 1000, distribution: "random" });
  assert.equal(r.status, 400);
});
