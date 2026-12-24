// Unit tests for Sales Target / Incentive arithmetic and the new periods (no database).
// Run: npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  toPaise, rupees, allocate, orderNet, productContribution, pace, entitlement, qualifies, describeRule, progressBand,
} from "../../src/modules/salesTarget/salesTarget.math";
import { periodRange, periodLabelOf, periodKeyOf, parseTargetInput, fyHalfKey, fyKey, isoWeekKey } from "../../src/modules/salesTarget/salesTarget.rules";

const order = (items: any[], extra: any = {}) => ({ items, subTotal: items.reduce((s, i) => s + i.value, 0), ...extra });
const line = (subCategoryId: number, value: number, quantity = 1, baseUnit = "Nos") => ({ subCategoryId, value, quantity, rate: value / quantity, baseUnit, itemName: `P${subCategoryId}` });

// ── Money ────────────────────────────────────────────────────────────────
test("M1 toPaise is exact for rupee strings and numbers", () => {
  assert.equal(toPaise("1.005"), 101);
  assert.equal(toPaise(99999.99), 9999999);
  assert.equal(toPaise("100000"), 10000000);
  assert.equal(toPaise("-40.5"), -4050);
  assert.equal(toPaise(""), 0);
  assert.equal(rupees(1047619), 10476.19);
});

test("M2 allocate always adds back to the total", () => {
  for (const [total, w] of [[100, [1, 1, 1]], [10000001, [3, 7]], [-500, [2, 3]], [1, [5, 5, 5, 5]]] as [number, number[]][]) {
    const out = allocate(total, w);
    assert.equal(out.reduce((s, v) => s + v, 0), total);
  }
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
});

// ── Order net (pre-GST, after discounts) ─────────────────────────────────
test("M3 ₹1,20,000 pre-tax order: A ₹80,000 + B ₹40,000 → overall 1.2L, A 80k", () => {
  const n = orderNet(order([line(1, 80000), line(2, 40000)], { igst: 21600, totalValue: 141600 }));
  assert.equal(n.netPaise, 12000000);
  assert.equal(n.estimated, false);
  assert.equal(productContribution(n, null).netPaise, 12000000);
  assert.equal(productContribution(n, new Set([1])).netPaise, 8000000);
  assert.equal(productContribution(n, new Set([2])).netPaise, 4000000);
});

test("M4 GST is excluded and the order discount is shared between taxable value and tax", () => {
  // Real order shape: subTotal 18,500 + IGST 3,330 − ₹2 order discount = 21,828.
  const n = orderNet({ items: [line(7, 18500)], subTotal: 18500, igst: 3330, overallDiscount: 2, totalValue: 21828 });
  // pre-GST share of ₹2 = 2 × 18500 / 21830 = ₹1.69
  assert.equal(n.netPaise, 1850000 - 169);
  assert.equal(n.lines[0].netPaise, n.netPaise);
});

test("M5 order discount is allocated over lines in proportion; lines add up to the order net", () => {
  const n = orderNet({ items: [line(1, 60000), line(2, 30000), line(3, 10000.01)], subTotal: 100000.01, overallDiscount: 1000 });
  assert.equal(n.lines.reduce((s, l) => s + l.netPaise, 0), n.netPaise);
  assert.equal(n.netPaise, 10000001 - 100000);
  assert.ok(Math.abs(n.lines[0].netPaise - 5940000) <= 1);
});

test("M6 line discount is applied once (line value already has it)", () => {
  const n = orderNet({ items: [{ subCategoryId: 1, quantity: 2, rate: 500, discount: 10, value: 900 }], subTotal: 900 });
  assert.equal(n.netPaise, 90000);
  const n2 = orderNet({ items: [{ subCategoryId: 1, quantity: 2, rate: 500, discount: 10 }], subTotal: 900 });
  assert.equal(n2.lines[0].grossPaise, 90000, "value missing → qty × rate − 10%");
});

test("M7 repeated product lines: one order, quantities added; incompatible units flagged", () => {
  const n = orderNet(order([line(1, 1000, 2), line(1, 3000, 3), line(2, 500, 1, "Box")]));
  const c = productContribution(n, new Set([1]));
  assert.equal(c.netPaise, 400000);
  assert.equal(c.quantity, 5);
  assert.equal(c.counts, true);
  assert.equal(c.unitsCompatible, true);
  assert.equal(productContribution(n, new Set([1, 2])).unitsCompatible, false);
  assert.equal(productContribution(n, new Set([9])).counts, false);
});

test("M8 missing subTotal and items → totalValue, flagged estimated; unmapped lines counted", () => {
  const n = orderNet({ totalValue: 5000 });
  assert.equal(n.estimated, true);
  assert.equal(n.netPaise, 500000);
  assert.equal(orderNet({ items: [{ itemName: "x", value: 10, quantity: 1 }], subTotal: 10 }).unmappedLines, 1);
  assert.equal(orderNet({ quotation: { items: [line(1, 10)], subTotal: 10 } }).netPaise, 1000, "nested document");
});

// ── Pace (spec example) ──────────────────────────────────────────────────
test("M9 day 10 of 30, ₹3,00,000 goal, ₹80,000 achieved", () => {
  const p = pace(30000000, 8000000, "2026-11-01", "2026-11-30", "2026-11-10");
  assert.equal(p.phase, "active");
  assert.equal(p.plannedDaily, 1000000); // ₹10,000
  assert.equal(p.actualDaily, 800000); // ₹8,000
  assert.equal(p.remaining, 22000000); // ₹2,20,000
  assert.equal(p.remainingDays, 21);
  assert.equal(p.requiredDaily, 1047619); // ₹10,476.19
  assert.equal(p.expectedByToday, 10000000);
  assert.equal(p.aheadBy, -2000000); // ₹20,000 behind
  assert.equal(p.projected, 24000000);
  assert.equal(p.progressPercent, 26.67);
});

test("M10 pace edges: before start, after end, achieved, whole units round up, uncapped %", () => {
  const before = pace(1000, 0, "2026-12-10", "2026-12-19", "2026-12-01");
  assert.equal(before.actualDaily, null);
  assert.equal(before.phase, "upcoming");
  const after = pace(1000, 400, "2026-12-01", "2026-12-10", "2026-12-20");
  assert.equal(after.requiredDaily, null);
  assert.equal(after.actualDaily, 40);
  assert.equal(pace(1000, 1500, "2026-12-01", "2026-12-10", "2026-12-05").requiredDaily, 0);
  assert.equal(pace(1000, 1500, "2026-12-01", "2026-12-10", "2026-12-05").progressPercent, 150);
  assert.equal(pace(10, 3, "2026-12-01", "2026-12-10", "2026-12-08", true).requiredDaily, 3, "7 units over 3 days → 3/day");
  const oneDay = pace(500, 100, "2026-12-22", "2026-12-22", "2026-12-22");
  assert.equal(oneDay.remainingDays, 1);
  assert.equal(oneDay.requiredDaily, 400);
  assert.equal(progressBand(49.99), "red");
  assert.equal(progressBand(50), "amber");
  assert.equal(progressBand(100), "green");
});

// ── Challenge entitlement (spec table) ───────────────────────────────────
const C = { minNetPaise: 10000000, logic: "AND" as const };
const R = { type: "percent" as const, rateBps: 1000 };
const ent = (rupee: number) => entitlement(C, R, { netPaise: toPaise(rupee), units: 0, orders: 1 });

test("M11 ₹1 lakh / 10% challenge: cumulative per person, full amount once qualified", () => {
  assert.equal(ent(60000), 0);
  assert.equal(ent(100000), 1000000); // +40k → ₹10,000
  assert.equal(ent(120000), 1200000); // +20k → ₹12,000
  assert.equal(ent(100000), 1000000); // cancel 20k → back to ₹10,000
  assert.equal(ent(60000), 0); // cancel 40k → ₹0
  assert.equal(ent(99999.99), 0);
  assert.equal(ent(100000), 1000000);
});

test("M12 two people at ₹60k and ₹40k earn nothing on individual ₹1L challenges", () => {
  assert.equal(ent(60000) + ent(40000), 0);
});

test("M13 A-only ₹1L challenge on a ₹1.2L order with A = ₹80k pays zero", () => {
  const n = orderNet(order([line(1, 80000), line(2, 40000)]));
  const a = productContribution(n, new Set([1]));
  assert.equal(entitlement(C, R, { netPaise: a.netPaise, units: a.quantity, orders: 1 }), 0);
});

test("M14 conditions: AND / OR, units and orders, fixed reward, cap, nothing configured", () => {
  const t = { netPaise: 5000000, units: 12, orders: 3 };
  assert.equal(qualifies({ minNetPaise: 10000000, minUnits: 10, logic: "OR" }, t), true);
  assert.equal(qualifies({ minNetPaise: 10000000, minUnits: 10, logic: "AND" }, t), false);
  assert.equal(qualifies({ minOrders: 3, logic: "AND" }, t), true);
  assert.equal(qualifies({ logic: "AND" }, t), false);
  assert.equal(entitlement({ minUnits: 10, logic: "AND" }, { type: "fixed", fixedPaise: 50000 }, t), 50000);
  assert.equal(entitlement({ minOrders: 1, logic: "AND" }, { type: "percent", rateBps: 1000, capPaise: 300000 }, t), 300000);
  assert.match(describeRule(C, R, "all products"), /₹1,00,000.*10% of all qualifying net sales/);
});

// ── New periods ──────────────────────────────────────────────────────────
test("M15 daily, FY half-years, FY annual, legacy yearly, ISO weeks, leap days", () => {
  assert.deepEqual(periodRange("daily", "2028-02-29"), { startDate: "2028-02-29", endDate: "2028-02-29" });
  assert.deepEqual(periodRange("half_yearly", "2026-H1"), { startDate: "2026-04-01", endDate: "2026-09-30" });
  assert.deepEqual(periodRange("half_yearly", "FY2026-H2"), { startDate: "2026-10-01", endDate: "2027-03-31" });
  assert.deepEqual(periodRange("annual", "FY2026"), { startDate: "2026-04-01", endDate: "2027-03-31" });
  assert.deepEqual(periodRange("yearly", "2026"), { startDate: "2026-01-01", endDate: "2026-12-31" }, "legacy yearly stays calendar");
  assert.deepEqual(periodRange("quarterly", "2026-Q4"), { startDate: "2027-01-01", endDate: "2027-03-31" });
  assert.equal(fyHalfKey("2027-03-31"), "2026-H2");
  assert.equal(fyHalfKey("2026-04-01"), "2026-H1");
  assert.equal(fyKey("2027-03-31"), "FY2026");
  assert.equal(isoWeekKey("2026-12-31"), "2026-W53");
  assert.equal(isoWeekKey("2027-01-03"), "2026-W53");
  assert.equal(periodLabelOf("half_yearly", "2026-10-01", "2027-03-31"), "H2 FY 2026-27 (Oct 2026–Mar 2027)");
  assert.equal(periodLabelOf("annual", "2026-04-01", "2027-03-31"), "FY 2026-27 (Apr 2026–Mar 2027)");
  assert.equal(periodKeyOf("daily", "2026-12-22"), "2026-12-22");
});

test("M16 period input: daily is one day; FY half / annual need exact dates", () => {
  const base = { name: "t", targetAmount: 1000 };
  assert.equal(parseTargetInput({ ...base, periodType: "daily", period: "2026-12-22" }).endDate, "2026-12-22");
  assert.throws(() => parseTargetInput({ ...base, periodType: "daily", startDate: "2026-12-22", endDate: "2026-12-23" }), /one day/);
  assert.throws(() => parseTargetInput({ ...base, periodType: "annual", startDate: "2026-01-01", endDate: "2026-12-31" }), /exact dates/);
  assert.equal(parseTargetInput({ ...base, periodType: "half_yearly", period: "2026-H2" }).startDate, "2026-10-01");
});
