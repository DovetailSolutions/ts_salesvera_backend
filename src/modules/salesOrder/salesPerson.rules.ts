// Who a new sale order belongs to (POST /admin|/api/addquotation). Pure rule,
// unit-tested in tests/unit/salesPersonRules.test.ts.
//
// The order's owner (quotations.userId) is who the sale counts for: their
// sales target and their incentives. By default that is whoever creates it.
// An admin / owner or a manager may create it for someone in their scope
// (salesPersonId); an employee only ever for themselves.
import { ServiceError } from "../shared/serviceError";

export interface SalesPersonCandidate {
  id: number;
  role: string;
  status: string;
}

const ADMIN_ROLES = ["admin", "user"];

export const parseSalesPersonId = (raw: unknown): number | null => {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new ServiceError("salesPersonId must be a user id", 400, { field: "salesPersonId" });
  return n;
};

/**
 * callerRole / callerId: who is creating the order.
 * requested: parsed salesPersonId (null = the caller).
 * inScope: ids the caller may act for (admin: company; manager: own team).
 * person: the requested user (role, status), or null when not found.
 */
export const decideSalesPerson = (
  callerRole: string,
  callerId: number,
  requested: number | null,
  inScope: Set<number>,
  person: SalesPersonCandidate | null
): number => {
  if (requested === null || requested === callerId) return callerId;
  if (!ADMIN_ROLES.includes(callerRole) && callerRole !== "manager") {
    throw new ServiceError("You can only create sale orders for yourself", 403, { field: "salesPersonId", code: "SALES_PERSON_NOT_ALLOWED" });
  }
  if (!person || !inScope.has(requested)) {
    throw new ServiceError("That person isn't in your team", 403, { field: "salesPersonId", code: "SALES_PERSON_NOT_ALLOWED" });
  }
  if (person.status !== "active") throw new ServiceError("That person isn't active", 400, { field: "salesPersonId", code: "SALES_PERSON_INACTIVE" });
  if (!["employee", "manager"].includes(person.role)) {
    throw new ServiceError("A sale order can only be given to an employee or a manager", 400, { field: "salesPersonId", code: "SALES_PERSON_ROLE" });
  }
  return requested;
};
