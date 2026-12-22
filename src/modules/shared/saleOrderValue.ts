// ============================================================
// The ONE definition of a sale order's value, shared by every module that
// reports on sale orders (Leads "Order Value", Sales Target achievement).
//
// Value = quotations.quotation.totalValue — the order total the sale order
// form saves: sum of line values (quantity × rate, after line discount),
// EXCLUDING GST. Some rows keep the document one level deeper
// (quotation.quotation), so both places are read. A non-numeric or missing
// value counts as 0 rather than failing the whole query.
// ============================================================

/** SQL expression (numeric) for the value of the sale order aliased `alias`. */
export function orderValueSql(alias: string): string {
  const raw = `COALESCE(${alias}."quotation"->>'totalValue', ${alias}."quotation"->'quotation'->>'totalValue')`;
  return `(CASE WHEN ${raw} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${raw})::numeric ELSE 0 END)`;
}

/**
 * Sale order statuses that count as a completed / confirmed sale. "accepted"
 * is the status at which the existing workflow commits the sale (it is the
 * status that deducts stock — modules/inventory applySaleOrderStock). Draft,
 * sent and imported orders are not sales yet; rejected, cancelled and
 * deleted orders never are.
 */
export const QUALIFYING_ORDER_STATUSES = ["accepted"] as const;

/**
 * NET sales of the sale order aliased `alias`: pre-GST, after line discounts
 * AND the order discount — the Sales Target / Incentive definition (same
 * formula as salesTarget.math orderNet, which is unit-tested):
 *   subTotal − ROUND(overallDiscount × subTotal ÷ (subTotal + cgst + sgst + igst), 2)
 * The order discount is taken off the GST-inclusive total by the sale order
 * form, so only its pre-GST share comes off here. No subTotal (very old or
 * imported rows) → totalValue (an estimate). Leads' "Order Value" keeps
 * orderValueSql.
 */
export function orderNetSql(alias: string): string {
  const doc = `COALESCE(${alias}."quotation"::jsonb->'quotation', ${alias}."quotation"::jsonb)`;
  const n = (k: string) => `(CASE WHEN (${doc}->>'${k}') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${doc}->>'${k}')::numeric ELSE 0 END)`;
  const hasSub = `((${doc}->>'subTotal') ~ '^-?[0-9]+(\\.[0-9]+)?$')`;
  const gst = `(${n("cgst")} + ${n("sgst")} + ${n("igst")})`;
  const share = `(CASE WHEN ${n("overallDiscount")} > 0 AND (${n("subTotal")} + ${gst}) > 0
                       THEN ROUND(${n("overallDiscount")} * ${n("subTotal")} / (${n("subTotal")} + ${gst}), 2) ELSE 0 END)`;
  return `(CASE WHEN ${hasSub} THEN GREATEST(${n("subTotal")} - ${share}, 0) ELSE ${orderValueSql(alias)} END)`;
}
