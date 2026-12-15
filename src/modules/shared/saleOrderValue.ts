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
