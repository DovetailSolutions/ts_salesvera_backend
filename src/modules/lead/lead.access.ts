import { QueryTypes, Transaction } from "sequelize";
import { sequelize } from "../../config/dbConnection";

// ============================================================
// users."leadsEnabled" (migration 0063) — read with raw SQL, never through
// the shared User model, so a database that hasn't run the migration yet
// keeps working everywhere else. Kept in its own small file so the profile
// endpoints can use it without importing the whole Leads service.
// ============================================================

/** users."leadsEnabled" for many users at once (missing → false). */
export const leadsEnabledMap = async (userIds: number[], transaction?: Transaction): Promise<Map<number, boolean>> => {
  const ids = Array.from(new Set(userIds.map(Number).filter(Boolean)));
  if (!ids.length) return new Map();
  const rows: any[] = await sequelize.query(`SELECT "id", "leadsEnabled" FROM "users" WHERE "id" IN (:ids)`, {
    replacements: { ids }, type: QueryTypes.SELECT, transaction,
  });
  return new Map(rows.map((r) => [Number(r.id), r.leadsEnabled === true]));
};

export const isLeadsEnabled = async (userId: number): Promise<boolean> =>
  (await leadsEnabledMap([userId])).get(Number(userId)) === true;

/** For profile responses — false (never throws) when the column isn't there yet. */
export const leadsEnabledOrFalse = async (userId: number): Promise<boolean> => {
  try {
    return await isLeadsEnabled(userId);
  } catch {
    return false;
  }
};
