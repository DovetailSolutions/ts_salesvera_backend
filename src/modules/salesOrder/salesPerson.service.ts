import { QueryTypes } from "sequelize";
import { sequelize } from "../../config/dbConnection";
import { peopleInScope } from "../salesTarget/salesTarget.service";
import { getAllChildUserIds } from "../shared/userHierarchy";
import { decideSalesPerson, parseSalesPersonId } from "./salesPerson.rules";

const PICKER_ROLES = ["admin", "user", "manager"];

/**
 * People a caller may create a sale order for: in their sales scope (admin /
 * owner: company; manager: own team) AND in their sale-order hierarchy, so
 * the order stays in the caller's Sales Order list and they can still edit
 * or cancel it (assertCanChangeSaleOrder).
 */
const allowedIds = async (userData: any): Promise<Set<number>> => {
  const callerId = Number(userData?.userId);
  const role = String(userData?.role ?? "");
  if (!PICKER_ROLES.includes(role)) return new Set();
  const caller = { userId: callerId, role, companyId: userData?.companyId ? Number(userData.companyId) : null };
  const [scope, tree] = await Promise.all([peopleInScope(caller), getAllChildUserIds(callerId)]);
  const inTree = new Set(tree.map(Number));
  return new Set(scope.map(Number).filter((id) => id !== callerId && inTree.has(id)));
};

/** GET /admin/salesorder/sales-people — the "Sales person" choices of the sale order form. */
export const listSalesPeople = async (userData: any) => {
  const ids = Array.from(await allowedIds(userData));
  if (!ids.length) return { people: [] };
  const rows: any[] = await sequelize.query(
    `SELECT "id", "firstName", "lastName", "role", "employeeCode" FROM "users"
      WHERE "id" IN (:ids) AND "status" = 'active' AND "role" IN ('employee', 'manager')
      ORDER BY LOWER(COALESCE("firstName", '') || ' ' || COALESCE("lastName", '')), "id"`,
    { replacements: { ids }, type: QueryTypes.SELECT }
  );
  return {
    people: rows.map((u) => ({
      id: Number(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || `User ${u.id}`,
      role: u.role,
      employeeCode: u.employeeCode ?? null,
    })),
  };
};

/**
 * The owner of a new sale order. No salesPersonId (every existing caller)
 * → the creator, with no extra query. Otherwise it must be one of
 * listSalesPeople's people.
 */
export const resolveSalesPerson = async (userData: any, raw: unknown): Promise<number> => {
  const callerId = Number(userData?.userId);
  const role = String(userData?.role ?? "");
  const requested = parseSalesPersonId(raw);
  if (requested === null || requested === callerId) return callerId;
  if (!PICKER_ROLES.includes(role)) return decideSalesPerson(role, callerId, requested, new Set(), null);
  const scope = await allowedIds(userData);
  const [person]: any[] = await sequelize.query(`SELECT "id", "role", "status" FROM "users" WHERE "id" = :id`, {
    replacements: { id: requested }, type: QueryTypes.SELECT,
  });
  return decideSalesPerson(role, callerId, requested, scope, person ? { id: Number(person.id), role: String(person.role), status: String(person.status) } : null);
};
