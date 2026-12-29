import { test } from "node:test";
import assert from "node:assert/strict";
import { byBiggestGap, parseBoardSort, sortBoard, targetMismatch } from "../../src/modules/salesTarget/salesTarget.dashboard.rules";
import { pace } from "../../src/modules/salesTarget/salesTarget.math";

test("team target far from the members' targets is flagged (over 20% either way)", () => {
  // Demo Dec 2026: team ₹2,00,00,000 vs members ₹10,98,000.
  assert.deepEqual(targetMismatch(20000000, 1098000), { differenceAmount: -18902000, differencePercent: -94.5, mismatch: true });
  assert.equal(targetMismatch(100000, 120000).mismatch, false); // exactly 20% is fine
  assert.equal(targetMismatch(100000, 120001).mismatch, true);
  assert.equal(targetMismatch(100000, 79000).mismatch, true);
  assert.equal(targetMismatch(null, 50000).mismatch, false);
  assert.equal(targetMismatch(100000, 0).differencePercent, null);
});

test("needed per day = still to sell ÷ days left, today included", () => {
  // ₹1,80,58,452 left with 4 days (28–31 Dec) → ₹45,14,613 a day, as the card says.
  const p = pace(2000000000, 194154800, "2026-12-01", "2026-12-31", "2026-12-28");
  assert.equal(p.remainingDays, 4);
  assert.equal(p.requiredDaily, Math.round(1805845200 / 4));
  // Reached → 0; after the end → null; orders round up.
  assert.equal(pace(100, 150, "2026-12-01", "2026-12-31", "2026-12-28").requiredDaily, 0);
  assert.equal(pace(100, 10, "2026-12-01", "2026-12-31", "2027-01-02").requiredDaily, null);
  assert.equal(pace(10, 3, "2026-12-01", "2026-12-31", "2026-12-28", true).requiredDaily, 2);
});

test("leaderboard sort keeps real ranks and breaks ties by rank", () => {
  const rows = [
    { rank: 1, employee: { name: "Neha" }, ordersClosed: 27, revenue: 1171300, progressPercent: 234.3, requiredDaily: 0, draftAmount: 900000 },
    { rank: 2, employee: { name: "Aadhya" }, ordersClosed: 7, revenue: 166450, progressPercent: 116.7, requiredDaily: 0, draftAmount: 150000 },
    { rank: 3, employee: { name: "Amit" }, ordersClosed: 7, revenue: 129498, progressPercent: 64.8, requiredDaily: 17626, draftAmount: null },
  ];
  assert.deepEqual(sortBoard(rows, "name", "asc").map((r) => r.rank), [2, 3, 1]);
  assert.deepEqual(sortBoard(rows, "percent", "asc").map((r) => r.rank), [3, 2, 1]);
  assert.deepEqual(sortBoard(rows, "orders", "desc").map((r) => r.rank), [1, 2, 3]); // 7 = 7 → rank order
  assert.deepEqual(sortBoard(rows, "needed", "desc").map((r) => r.rank), [3, 1, 2]);
  assert.deepEqual(sortBoard(rows, "draft", "desc").map((r) => r.rank), [1, 2, 3]);
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, 3], "input is not changed");
});

test("sort params fall back safely", () => {
  assert.deepEqual(parseBoardSort(undefined, undefined), { sort: "rank", dir: "asc" });
  assert.deepEqual(parseBoardSort("sold", undefined), { sort: "sold", dir: "desc" });
  assert.deepEqual(parseBoardSort("SOLD", "ASC"), { sort: "sold", dir: "asc" });
  assert.deepEqual(parseBoardSort("drop table", "sideways"), { sort: "rank", dir: "asc" });
});

test("needs-attention list: biggest gap first", () => {
  const out = byBiggestGap([
    { id: "pooja", remainingAmount: 70000, progressPercent: 30 },
    { id: "amit", remainingAmount: 70502, progressPercent: 64.8 },
    { id: "rahul", remainingAmount: 47500, progressPercent: 40.6 },
    { id: "orders", remainingAmount: null, remainingOrders: 3, progressPercent: 10 },
  ]);
  assert.deepEqual(out.map((r) => r.id), ["amit", "pooja", "rahul", "orders"]);
});
