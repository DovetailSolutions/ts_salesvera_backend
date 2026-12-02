// Device security beyond punch-in: an employee with "Device security" on
// who logs in on a second phone can't create meetings or use sale orders /
// proforma invoices / invoices from it until an admin approves the device;
// the admin is notified. Only QA-tenant (".test") accounts are touched.
//
// Gated calls are sent with empty bodies: a blocked device answers 403 with
// a DEVICE_* code before any validation, an allowed one gets past the gate
// (any other answer) — so no real meeting or order is ever created.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { api, BASE, QA_PASSWORD } from "./helpers.mjs";
import { qaCompany, RUN } from "./fixtures.mjs";

const PHONE_A = { deviceId: `QA-PHONE-A-${RUN}`, devicename: "QA Phone A", deviceType: "android" };
const PHONE_B = { deviceId: `QA-PHONE-B-${RUN}`, devicename: "QA Phone B", deviceType: "android" };

// Every mobile route the gate covers (method, path).
const GATED = [
  ["POST", "/api/createmeeting"],
  ["POST", "/api/meeting/add"],
  ["POST", "/api/meeting/start"],
  ["POST", "/api/meeting/end"],
  ["POST", "/api/addquotation"],
  ["POST", "/api/updatequotation/0"],
  ["GET", "/api/getquotationpdflist"],
  ["POST", "/api/addinvoice"],
  ["GET", "/api/getinvoice"],
  ["GET", "/api/my-sales/counts"],
  ["GET", "/api/sale-orders/cancel-policy"],
  ["POST", "/api/sale-orders/0/cancel"],
];

let ctx, emp;
const code = (r) => r.body?.data?.code ?? null;
const isDeviceBlock = (r) => r.status === 403 && /^DEVICE_/.test(String(code(r)));

const mobileLogin = async (device) => {
  const r = await api("POST", "/api/login", null, { email: emp.email, password: QA_PASSWORD, ...device });
  assert.equal(r.status, 200, `mobile login: ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body.data.accessToken;
};

const adminNotifications = async () => {
  const r = await api("GET", "/admin/notifications?limit=50", ctx.admin);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  return JSON.stringify(r.body);
};

before(async () => {
  ctx = await qaCompany();
  emp = await ctx.newUser("employee", "devgate");
  const s = await api("PUT", `/admin/attendance-security/settings/${emp.id}`, ctx.admin, { isDeviceSecurityRequired: true });
  assert.ok(s.status < 300, `enable device security: ${JSON.stringify(s.body).slice(0, 200)}`);
});

test("first device is registered and allowed everywhere", async () => {
  const tokenA = await mobileLogin(PHONE_A);
  for (const [m, p] of GATED) {
    const r = await api(m, p, tokenA, m === "GET" ? undefined : {});
    assert.ok(!isDeviceBlock(r), `${m} ${p} blocked on the trusted phone: ${r.status} ${code(r)}`);
  }
});

let requestId;
test("second device is blocked on every gated route and the admin is notified", async () => {
  const tokenB = await mobileLogin(PHONE_B);
  for (const [m, p] of GATED) {
    const r = await api(m, p, tokenB, m === "GET" ? undefined : {});
    assert.ok(isDeviceBlock(r), `${m} ${p} not blocked on the new phone: ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    assert.equal(code(r), "DEVICE_CHANGE_PENDING");
    requestId ??= r.body.data.requestId;
    // One pending request per device, however many routes are tried.
    assert.equal(r.body.data.requestId, requestId, `${m} ${p} opened a second request`);
  }
  // The notification is sent in the background; give it a moment.
  await new Promise((res) => setTimeout(res, 1500));
  const n = await adminNotifications();
  assert.match(n, /Device Change Request/, "admin got no device change notification");
  assert.match(n, new RegExp(`"requestId":${requestId}\\b`), "notification doesn't point at the request");
});

test("trusted phone keeps working while the request is pending", async () => {
  const tokenA = await mobileLogin(PHONE_A);
  const r = await api("GET", "/api/my-sales/counts", tokenA);
  assert.ok(!isDeviceBlock(r), `${r.status} ${code(r)}`);
});

test("web (/admin) routes and users without device security are not gated", async () => {
  const tokenB = await mobileLogin(PHONE_B);
  const web = await api("GET", "/admin/sale-orders/cancel-policy", tokenB);
  assert.ok(!isDeviceBlock(web), `/admin route gated: ${web.status} ${code(web)}`);

  const free = await ctx.newUser("employee", "devfree");
  const r = await api("POST", "/api/login", null, { email: free.email, password: QA_PASSWORD, ...PHONE_B });
  const g = await api("GET", "/api/my-sales/counts", r.body.data.accessToken);
  assert.ok(!isDeviceBlock(g), `user without device security gated: ${g.status} ${code(g)}`);
});

test("a token with no device asks the user to log in again", async () => {
  const r = await api("POST", "/api/login", null, { email: emp.email, password: QA_PASSWORD });
  const g = await api("GET", "/api/my-sales/counts", r.body.data.accessToken);
  assert.equal(g.status, 400);
  assert.equal(code(g), "DEVICE_ID_MISSING");
  // The device can also come from the x-device-id header.
  const res = await fetch(`${BASE}/api/my-sales/counts`, {
    headers: { Authorization: `Bearer ${r.body.data.accessToken}`, "x-device-id": PHONE_B.deviceId },
  });
  const body = await res.json();
  assert.equal(res.status, 403);
  assert.equal(body?.data?.code, "DEVICE_CHANGE_PENDING");
});

test("after admin approval the new phone works and the old one needs approval", async () => {
  const a = await api("POST", `/admin/attendance-security/device-requests/${requestId}/approve`, ctx.admin, {});
  assert.ok(a.status < 300, `approve: ${JSON.stringify(a.body).slice(0, 200)}`);

  const tokenB = await mobileLogin(PHONE_B);
  for (const [m, p] of GATED) {
    const r = await api(m, p, tokenB, m === "GET" ? undefined : {});
    assert.ok(!isDeviceBlock(r), `${m} ${p} still blocked after approval: ${r.status} ${code(r)}`);
  }
  // A refreshed token keeps the device.
  const ref = await api("POST", "/api/refreshtoken", tokenB, {});
  const after = await api("GET", "/api/my-sales/counts", ref.body?.data?.token);
  assert.ok(!isDeviceBlock(after) && after.status !== 400, `refreshed token: ${after.status} ${code(after)}`);

  const tokenA = await mobileLogin(PHONE_A);
  const old = await api("GET", "/api/my-sales/counts", tokenA);
  assert.equal(code(old), "DEVICE_CHANGE_PENDING", "old phone should now need approval");
});
