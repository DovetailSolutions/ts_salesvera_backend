import { Sequelize, QueryTypes } from "sequelize";
import { resolveUserCompanyId } from "../modules/shared/rootCompany";

/**
 * Sale orders created from the mobile app were saved with companyId 0 (the
 * app does not send it, and POST /api/addquotation fell back to 0), so they
 * never showed in the company's sales targets or reports. The create is fixed
 * (it now uses the caller's company); this repairs the orders already saved:
 * each one gets its owner's company, worked out the same way as at login.
 * Orders whose owner has no company are left as they are. Safe to re-run.
 */
export async function up(sequelize: Sequelize): Promise<void> {
  const owners: any[] = await sequelize.query(
    `SELECT DISTINCT "userId" FROM "quotations" WHERE COALESCE("companyId", 0) = 0 AND "userId" IS NOT NULL`,
    { type: QueryTypes.SELECT }
  );
  let fixed = 0;
  for (const { userId } of owners) {
    const companyId = await resolveUserCompanyId(Number(userId));
    if (!companyId) {
      console.log(`   user ${userId}: no company found — orders left unchanged`);
      continue;
    }
    // Plain UPDATE (no model hooks); the sales target sweep picks the orders up.
    const [, count]: any = await sequelize.query(
      `UPDATE "quotations" SET "companyId" = :companyId WHERE "userId" = :userId AND COALESCE("companyId", 0) = 0`,
      { replacements: { companyId, userId: Number(userId) } }
    );
    fixed += Number(count?.rowCount ?? count ?? 0);
    console.log(`   user ${userId}: orders moved to company ${companyId}`);
  }
  console.log(`   ${fixed} sale order(s) given their owner's company`);
}
