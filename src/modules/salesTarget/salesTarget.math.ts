// ============================================================
// Sales Target / Incentives — pure arithmetic (no database, no I/O).
// Everything money is whole PAISE (integers); rupees appear only at the
// API edge. Every function here is unit-tested (tests/unit/salesTargetMath).
//
// ORDER NET SALES (pre-GST, after discounts) — the convention, verified
// against the sale order form (CreateQuotationModal.calculateTotals):
//   line value   = quantity × rate after the line discount, before GST
//                  (items[].value, as saved by web and app)
//   subTotal     = Σ line values
//   totalValue   = subTotal + GST − overallDiscount   (overallDiscount is
//                  rupees taken off the GST-inclusive total)
//   NET          = the order's pre-GST value after BOTH discounts
//                = subTotal − overallDiscount × subTotal ÷ (subTotal + GST)
//                  i.e. the order discount is shared between taxable value
//                  and tax in proportion, so NET + its GST = totalValue.
//   line net     = NET shared over the lines in proportion to their line
//                  values; leftover paise (largest remainder) make the lines
//                  add up to NET exactly. A line discount is applied once
//                  (it is already in the line value), never again.
// Missing subTotal → NET = totalValue, flagged estimated: true (lines share it).
// Rounding: half away from zero to the paisa at each step that divides.
// ============================================================

export type Paise = number;

/** Rupees (number or numeric string, any precision) → whole paise, exact for ≤ 2 decimals. */
export const toPaise = (v: unknown): Paise => {
  if (v === null || v === undefined || v === "") return 0;
  const s = String(v).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? Math.round(n * 100) : 0;
  }
  const neg = s.startsWith("-");
  const [int, frac = ""] = s.replace("-", "").split(".");
  const f3 = (frac + "000").slice(0, 3);
  let p = Number(int) * 100 + Number(f3.slice(0, 2));
  if (Number(f3[2]) >= 5) p += 1; // half up on the third decimal
  return neg ? -p : p;
};

/** Paise → rupees number with 2 decimals (for JSON). */
export const rupees = (p: Paise): number => Math.round(p) / 100;

/** a × num ÷ den rounded half away from zero (integers in, integer out). */
export const mulDivRound = (a: number, num: number, den: number): number => {
  if (den === 0) return 0;
  const x = (a * num) / den;
  return x >= 0 ? Math.floor(x + 0.5 + 1e-9) : -Math.floor(-x + 0.5 + 1e-9);
};

/** Split `total` over `weights` in proportion; Σ result === total (largest remainder). */
export const allocate = (total: Paise, weights: number[]): Paise[] => {
  const sum = weights.reduce((s, w) => s + Math.max(0, w), 0);
  if (!weights.length) return [];
  if (sum <= 0) {
    const out = weights.map(() => 0);
    out[0] = total;
    return out;
  }
  const raw = weights.map((w) => (Math.max(0, w) * total) / sum);
  const out = raw.map((r) => (total >= 0 ? Math.floor(r) : Math.ceil(r)));
  let left = total - out.reduce((s, v) => s + v, 0);
  const order = raw.map((r, i) => ({ i, frac: Math.abs(r - out[i]) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left !== 0 && k < order.length * 2; k++) {
    const idx = order[k % order.length].i;
    out[idx] += left > 0 ? 1 : -1;
    left += left > 0 ? -1 : 1;
  }
  return out;
};

export interface OrderLine {
  index: number;
  productId: number | null; // sub_categories.id (the company's inventory item)
  name: string;
  quantity: number;
  unit: string | null;
  grossPaise: Paise; // line value (after line discount, before GST)
  netPaise: Paise; // its share of the order NET
}

export interface OrderNet {
  netPaise: Paise;
  gstPaise: Paise;
  totalPaise: Paise;
  estimated: boolean; // NET came from totalValue (no subTotal / items)
  lines: OrderLine[];
  unmappedLines: number; // lines without a product id (flag for review)
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** The order document as saved (quotations.quotation, sometimes one level deeper). */
export const orderDoc = (quotation: any): any => (quotation?.quotation && typeof quotation.quotation === "object" ? quotation.quotation : quotation) || {};

/** NET sales of a sale order and of each of its lines (see header). */
export const orderNet = (quotation: any): OrderNet => {
  const d = orderDoc(quotation);
  const items: any[] = Array.isArray(d.items) ? d.items : [];
  const totalPaise = toPaise(d.totalValue);
  const gstPaise = toPaise(d.cgst) + toPaise(d.sgst) + toPaise(d.igst);
  const lineGross = items.map((it) => {
    if (it?.value !== undefined && it?.value !== null && it?.value !== "") return toPaise(it.value);
    const gross = toPaise(num(it?.quantity) * num(it?.rate));
    const pct = num(it?.discount);
    return gross - mulDivRound(gross, Math.round(pct * 100), 10_000) - toPaise(it?.discountAmt);
  });
  const hasSub = d.subTotal !== undefined && d.subTotal !== null && d.subTotal !== "";
  const subPaise = hasSub ? toPaise(d.subTotal) : 0;
  const estimated = !hasSub; // same rule as orderNetSql

  let netPaise: Paise;
  if (estimated) netPaise = totalPaise;
  else {
    const discount = Math.max(0, toPaise(d.overallDiscount));
    // Share of the order discount that falls on the pre-GST value.
    const preTaxDiscount = discount && subPaise + gstPaise > 0 ? mulDivRound(discount, subPaise, subPaise + gstPaise) : 0;
    netPaise = Math.max(0, subPaise - preTaxDiscount);
  }
  const shares = allocate(netPaise, lineGross);
  const lines: OrderLine[] = items.map((it, i) => {
    const pid = Number(it?.subCategoryId ?? it?.productId);
    return {
      index: i,
      productId: Number.isInteger(pid) && pid > 0 ? pid : null,
      name: String(it?.itemName ?? it?.name ?? ""),
      quantity: num(it?.quantity),
      unit: it?.baseUnit ? String(it.baseUnit) : it?.unit ? String(it.unit) : null,
      grossPaise: lineGross[i],
      netPaise: shares[i] ?? 0,
    };
  });
  return { netPaise, gstPaise, totalPaise, estimated, lines, unmappedLines: lines.filter((l) => l.productId === null).length };
};

/**
 * What one order contributes to a product scope: the net of its matching
 * lines, their quantity (only when all matching lines share one unit) and
 * whether it counts as an order (once, however many lines match).
 */
export const productContribution = (net: OrderNet, productIds: Set<number> | null) => {
  const lines = productIds ? net.lines.filter((l) => l.productId !== null && productIds.has(l.productId)) : net.lines;
  const units = new Set(lines.map((l) => (l.unit || "").toLowerCase()));
  return {
    netPaise: productIds ? lines.reduce((s, l) => s + l.netPaise, 0) : net.netPaise,
    quantity: lines.reduce((s, l) => s + l.quantity, 0),
    unitsCompatible: units.size <= 1,
    unit: lines[0]?.unit ?? null,
    counts: lines.length > 0 || (!productIds && net.netPaise > 0),
    lineIndexes: lines.map((l) => l.index),
  };
};

// ── Pace ─────────────────────────────────────────────────────────────────
//
// For a goal over [start, end] (inclusive IST days), on `today`:
//   totalDays       calendar days in the period
//   elapsedDays     days from start to today INCLUDING today (while active)
//   remainingDays   days from today to end INCLUDING today (while active)
//   plannedDaily    goal ÷ totalDays
//   actualDaily     achieved ÷ elapsedDays (zero-sales days included)
//   requiredDaily   remaining ÷ remainingDays (from today); whole units /
//                   orders round UP; 0 once achieved; null after the end
//   expectedByToday plannedDaily × elapsedDays
//   aheadBy         achieved − expectedByToday (negative = behind)
//   projected       actualDaily × totalDays
// Before the start there is no actual pace; after the end only the final
// average. Amounts are paise.

const DAY = 86_400_000;
const dayNum = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / DAY);

export interface Pace {
  phase: "upcoming" | "active" | "closed";
  totalDays: number;
  elapsedDays: number;
  remainingDays: number;
  goal: number;
  achieved: number;
  remaining: number;
  progressPercent: number | null; // uncapped
  plannedDaily: number;
  actualDaily: number | null;
  requiredDaily: number | null;
  expectedByToday: number | null;
  aheadBy: number | null;
  projected: number | null;
}

export const pace = (goal: number, achieved: number, startDate: string, endDate: string, today: string, wholeUnits = false): Pace => {
  const totalDays = Math.max(1, dayNum(endDate) - dayNum(startDate) + 1);
  const phase: Pace["phase"] = today < startDate ? "upcoming" : today > endDate ? "closed" : "active";
  const elapsedDays = phase === "upcoming" ? 0 : phase === "closed" ? totalDays : dayNum(today) - dayNum(startDate) + 1;
  const remainingDays = phase === "active" ? dayNum(endDate) - dayNum(today) + 1 : 0;
  const remaining = Math.max(goal - achieved, 0);
  const money = (x: number) => (wholeUnits ? Math.round(x * 100) / 100 : Math.round(x));
  const plannedDaily = money(goal / totalDays);
  const actualDaily = elapsedDays > 0 ? money(achieved / elapsedDays) : null;
  let requiredDaily: number | null = null;
  if (phase !== "closed") {
    const days = phase === "active" ? remainingDays : totalDays;
    requiredDaily = remaining === 0 ? 0 : wholeUnits ? Math.ceil(remaining / days) : Math.round(remaining / days);
  }
  const expectedByToday = phase === "active" ? money((goal / totalDays) * elapsedDays) : phase === "closed" ? goal : null;
  return {
    phase, totalDays, elapsedDays, remainingDays, goal, achieved, remaining,
    progressPercent: goal > 0 ? Math.round((achieved / goal) * 10_000) / 100 : null,
    plannedDaily,
    actualDaily: phase === "upcoming" ? null : actualDaily,
    requiredDaily,
    expectedByToday,
    aheadBy: expectedByToday === null || phase === "upcoming" ? null : achieved - expectedByToday,
    projected: phase === "active" && actualDaily !== null ? money((achieved / elapsedDays) * totalDays) : phase === "closed" ? achieved : null,
  };
};

/** Colour band for a progress percent: red < 50, amber 50–<100, green ≥ 100. */
export const progressBand = (pct: number | null): "red" | "amber" | "green" | null =>
  pct === null ? null : pct >= 100 ? "green" : pct >= 50 ? "amber" : "red";

// ── Incentive rules (typed conditions; never executable expressions) ────

export interface RuleConditions {
  minNetPaise?: Paise | null; // minimum qualifying net sales
  minUnits?: number | null; // minimum quantity of the selected products
  minOrders?: number | null; // minimum distinct orders
  logic: "AND" | "OR"; // how the configured conditions combine
}

export interface RuleReward {
  type: "fixed" | "percent";
  fixedPaise?: Paise | null; // type fixed
  rateBps?: number | null; // type percent: basis points of qualifying net (1000 = 10%)
  capPaise?: Paise | null; // optional cap per person per window
}

export interface WindowTotals {
  netPaise: Paise;
  units: number;
  orders: number;
}

/** Are the configured conditions met? Unset conditions are ignored; none set → never. */
export const qualifies = (c: RuleConditions, t: WindowTotals): boolean => {
  const checks: boolean[] = [];
  if (c.minNetPaise !== undefined && c.minNetPaise !== null) checks.push(t.netPaise >= c.minNetPaise);
  if (c.minUnits !== undefined && c.minUnits !== null) checks.push(t.units >= c.minUnits);
  if (c.minOrders !== undefined && c.minOrders !== null) checks.push(t.orders >= c.minOrders);
  if (!checks.length) return false;
  return c.logic === "OR" ? checks.some(Boolean) : checks.every(Boolean);
};

/**
 * The entitlement for one person's window totals: cumulative, not per order.
 * Below the threshold → 0; at or above → fixed amount, or rate × the FULL
 * qualifying net (not just the part above the threshold), capped if set.
 */
export const entitlement = (c: RuleConditions, r: RuleReward, t: WindowTotals): Paise => {
  if (!qualifies(c, t)) return 0;
  let amount = r.type === "fixed" ? Math.max(0, r.fixedPaise ?? 0) : mulDivRound(Math.max(0, t.netPaise), Math.max(0, r.rateBps ?? 0), 10_000);
  if (r.capPaise !== undefined && r.capPaise !== null && r.capPaise >= 0) amount = Math.min(amount, r.capPaise);
  return amount;
};

/** Plain-language summary of a rule (shown before publishing). */
export const describeRule = (c: RuleConditions, r: RuleReward, productLabel: string): string => {
  const inr = (p: Paise) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  const parts: string[] = [];
  if (c.minNetPaise != null) parts.push(`net sales of at least ${inr(c.minNetPaise)}`);
  if (c.minUnits != null) parts.push(`at least ${c.minUnits} unit${c.minUnits === 1 ? "" : "s"}`);
  if (c.minOrders != null) parts.push(`at least ${c.minOrders} order${c.minOrders === 1 ? "" : "s"}`);
  const cond = parts.join(c.logic === "OR" ? " or " : " and ");
  const reward = r.type === "fixed"
    ? `earns ${inr(r.fixedPaise ?? 0)}`
    : `earns ${((r.rateBps ?? 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}% of all qualifying net sales`;
  const cap = r.capPaise != null ? `, up to ${inr(r.capPaise)}` : "";
  return `Each person who reaches ${cond || "(no condition)"} on ${productLabel} ${reward}${cap}. Sales are counted before GST, after discounts; a cancelled order comes off again.`;
};
