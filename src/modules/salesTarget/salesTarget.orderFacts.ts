import { QueryTypes } from "sequelize";
import { sequelize } from "../../config/dbConnection";
import { orderNetSql as orderValueSql } from "../shared/saleOrderValue"; // net, pre-GST (see saleOrderValue)
import { ELIGIBLE_ORDER_SQL, ORDER_DAY_SQL, TargetRow, targetOwnerSource } from "./salesTarget.service";

// Sales Target — per-target facts from the SAME credited orders as the
// achievement (used by the manager dashboard, its export and My Sales Target).

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Per target, from the same credited orders as the achievement: how much of it
 * is still in DRAFT orders (counted, shown separately to managers) and the
 * last order day. Product targets count only matching lines, so their draft
 * share isn't split out (null).
 */
export type OrderFacts = { draftAmount: number | null; draftOrders: number | null; lastOrderDate: string | null };
export const orderFactsOf = async (targets: TargetRow[]): Promise<Map<number, OrderFacts>> => {
  const out = new Map<number, OrderFacts>();
  targets.forEach((t) => out.set(t.id, { draftAmount: null, draftOrders: null, lastOrderDate: null }));
  const plain = targets.filter((t) => !(t.scope === "product" && t.productKey));
  if (!plain.length) return out;
  const replacements: Record<string, any> = {};
  const source = await targetOwnerSource(plain, replacements);
  if (!source) return out;
  plain.forEach((t) => out.set(t.id, { draftAmount: 0, draftOrders: 0, lastOrderDate: null }));
  const rows: any[] = await sequelize.query(
    `SELECT t.tid,
            COUNT(DISTINCT q."id") FILTER (WHERE q."status" = 'draft')::int AS "draftOrders",
            COALESCE(SUM(${orderValueSql("q")}) FILTER (WHERE q."status" = 'draft'), 0)::float AS "draftAmount",
            MAX(${ORDER_DAY_SQL})::text AS "lastOrderDate"
       FROM ${source} JOIN "quotations" q ON ${ELIGIBLE_ORDER_SQL}
      GROUP BY t.tid`,
    { replacements, type: QueryTypes.SELECT }
  );
  rows.forEach((r) => out.set(Number(r.tid), { draftAmount: round2(Number(r.draftAmount) || 0), draftOrders: Number(r.draftOrders) || 0, lastOrderDate: r.lastOrderDate ? String(r.lastOrderDate).slice(0, 10) : null }));
  return out;
};
