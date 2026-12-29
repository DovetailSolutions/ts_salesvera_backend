import { QueryTypes, Transaction } from "sequelize";
import ExcelJS from "exceljs";
import { sequelize, Quotations, Company, CompanyAdmin } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
// Batched (level-by-level) team walk: same people as getCompanyScopedChildUserIds,
// far fewer DB round trips (it took ~4.6 s per call for the demo admin).
import { getCompanyScopedChildUserIdsFast as getCompanyScopedChildUserIds } from "../shared/userHierarchy";
import { resolveCompanyEmployeeIds } from "../shared/companyAccess";
import { resolveCompanyClientScope } from "../client/client.service";
import * as InventoryService from "../inventory/inventory.service";
import { sendNotification, emitToUser } from "../../config/notificationService";
import { NotificationType } from "../../app/model/Notification";
import { generateQuotationNumber } from "../../app/controller/admin";
import { isLeadsEnabled, leadsEnabledOrFalse } from "./lead.access";
import { userHasPermission } from "../../config/checkPermission";
import { orderValueSql } from "../shared/saleOrderValue";
import { changePercent, confirmedConversion, previousPeriod, trendBucket } from "./lead.insights.rules";
import { draftOrderValue, followUpClause, followUpForStatusChange, lostReasonBreakdown, mayReorder, usesConfirmedConversion } from "./lead.employee.rules";
import { Lead, LeadHistory, LeadProduct, LeadStatus, OPEN_STATUSES, MANUAL_STATUSES, MANUAL_SOURCES, LeadEvent } from "./lead.models";
import {
  ListFilters, ProductLine, SOURCE_LABELS, STATUS_LABELS,
  assertNotClosed, assertOnlyEditableFields, assertStatusChange, conversionRate, findDuplicateLead, parseFollowUpDate, parseListFilters,
  parseManualStatus, parseNotes, parsePositiveId, parseProducts, parseSource, todayIST,
} from "./lead.validation";

// ============================================================
// Leads (Basic CRM).
//
// Who sees what (always inside the caller's active company, from the JWT):
//   admin / owner ("user")  every lead of the company
//   manager                 leads owned by themself or anyone in their team
//                           (company-scoped creator tree, as everywhere else)
//   employee                only their own leads, and only while an admin has
//                           Leads switched on for them (users."leadsEnabled") —
//                           otherwise every Leads API answers 403. Their leads
//                           stay in place and remain visible to admin/manager.
// On top of that the caller needs the matching permission (lead:view / create /
// update / move / export — checked in lead.routes.ts). Moving a lead is
// admin/manager only, whatever their permissions. Won is set by hand, or by creating a sale order
// from the lead (createSalesOrderFromLead) in the same transaction as the
// order. Once a lead has its sale order it is closed.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
  channel?: string | null;
}

const ADMIN_ROLES = ["admin", "user"];
const isAdmin = (c: Caller) => ADMIN_ROLES.includes(c.role);
const isManager = (c: Caller) => c.role === "manager";
const isEmployee = (c: Caller) => c.role === "employee";

const fullName = (u: any) =>
  [u?.firstName, u?.lastName].map((p) => String(p ?? "").trim()).filter(Boolean).join(" ") || u?.email || "Someone";

const companyOf = (caller: Caller): number => {
  const id = Number(caller.companyId);
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError("No active company is associated with your account", 403);
  return id;
};

// ── Module access ────────────────────────────────────────────────────────

/** Gate in front of every Leads API (lead.routes.ts). */
export const assertLeadsAccess = async (caller: Caller) => {
  if (isAdmin(caller) || isManager(caller)) {
    companyOf(caller);
    return;
  }
  if (!isEmployee(caller)) throw new ServiceError("Leads is not available for your role", 403, { code: "LEADS_ROLE" });
  // Employees use Leads on the web too (same rules as the app): only the
  // admin's Leads switch below and the lead permissions decide.
  companyOf(caller);
  if (!(await isLeadsEnabled(caller.userId))) {
    throw new ServiceError("The Leads module is not enabled for your account. Please contact your admin.", 403, { code: "LEADS_DISABLED" });
  }
};

/** What the app needs to decide whether to show the Leads menu. */
export const getMyAccess = async (caller: Caller) => {
  const roleOk = isAdmin(caller) || isManager(caller) || isEmployee(caller);
  const [canView, canCreate, canEdit, canMove, canExport] = await Promise.all(
    ["view", "create", "update", "move", "export"].map((a) => userHasPermission(caller.userId, caller.role, "lead", a))
  );
  const enabled = isEmployee(caller) ? await leadsEnabledOrFalse(caller.userId) : roleOk && canView;
  return {
    enabled: roleOk && enabled,
    leadsEnabled: isEmployee(caller) ? enabled : null,
    role: caller.role,
    canViewTeam: isAdmin(caller) || isManager(caller),
    canCreate: enabled && canCreate,
    canEdit: enabled && canEdit,
    canMove: enabled && canMove && (isAdmin(caller) || isManager(caller)),
    canExport: enabled && canExport && (isAdmin(caller) || isManager(caller)),
    statuses: MANUAL_STATUSES,
    // sources: what a lead can be given by hand; allSources: for filters and labels (adds "QR scan").
    sources: MANUAL_SOURCES.map((value) => ({ value, label: SOURCE_LABELS[value] })),
    allSources: Object.entries(SOURCE_LABELS).map(([value, label]) => ({ value, label })),
  };
};

// ── Scope ────────────────────────────────────────────────────────────────

interface Scope {
  companyId: number;
  ownerIds: number[] | null; // null = whole company
}

const scopeOf = async (caller: Caller): Promise<Scope> => {
  const companyId = companyOf(caller);
  if (isAdmin(caller)) return { companyId, ownerIds: null };
  if (isManager(caller)) {
    const team = await getCompanyScopedChildUserIds(caller.userId, companyId);
    return { companyId, ownerIds: Array.from(new Set([caller.userId, ...team.map(Number)])) };
  }
  if (isEmployee(caller)) return { companyId, ownerIds: [caller.userId] };
  throw new ServiceError("Leads is not available for your role", 403);
};

const inScope = (scope: Scope, ownerId: number) => scope.ownerIds === null || scope.ownerIds.includes(Number(ownerId));

/** People of the company (admins, managers, branch employees) plus the caller's team. */
const companyPeopleIds = async (caller: Caller, companyId: number): Promise<number[]> => {
  const [roster, team] = await Promise.all([
    resolveCompanyEmployeeIds(companyId),
    getCompanyScopedChildUserIds(caller.userId, companyId),
  ]);
  return Array.from(new Set([...roster.allIds, ...team].map(Number)));
};

// ── Eligible owners ──────────────────────────────────────────────────────

/**
 * People a lead may be given to: active managers, and active employees with
 * Leads enabled — admin: anyone in the company; manager: themself and their
 * team; employee: only themself.
 */
export const getEligibleOwners = async (caller: Caller): Promise<any[]> => {
  const companyId = companyOf(caller);
  let pool: number[];
  if (isAdmin(caller)) pool = await companyPeopleIds(caller, companyId);
  else if (isManager(caller)) pool = (await scopeOf(caller)).ownerIds ?? [];
  else pool = [caller.userId];
  if (!pool.length) return [];
  const rows: any[] = await sequelize.query(
    `SELECT "id", "firstName", "lastName", "email", "role", "leadsEnabled"
       FROM "users"
      WHERE "id" IN (:pool) AND "status" = 'active'
        AND ("role" = 'manager' OR ("role" = 'employee' AND "leadsEnabled" = true))
      ORDER BY ("id" = :self) DESC, "role" DESC, "firstName" ASC NULLS LAST, "id" ASC`,
    { replacements: { pool, self: caller.userId }, type: QueryTypes.SELECT }
  );
  return rows.map((r) => ({ id: Number(r.id), name: fullName(r), email: r.email, role: r.role, isSelf: Number(r.id) === caller.userId }));
};

const assertEligibleOwner = async (caller: Caller, ownerId: number) => {
  const owners = await getEligibleOwners(caller);
  const owner = owners.find((o) => o.id === ownerId);
  if (owner) return owner;
  const [row]: any[] = await sequelize.query(`SELECT "id", "role", "status", "leadsEnabled" FROM "users" WHERE "id" = :id`, {
    replacements: { id: ownerId }, type: QueryTypes.SELECT,
  });
  if (row && row.role === "employee" && row.leadsEnabled !== true && (isAdmin(caller) || (await scopeOf(caller)).ownerIds?.includes(ownerId))) {
    throw new ServiceError("The Leads module is not enabled for this employee", 400, { code: "OWNER_LEADS_DISABLED", field: "ownerId" });
  }
  throw new ServiceError(
    isManager(caller)
      ? "You can assign leads only to yourself or an eligible member of your team"
      : isEmployee(caller)
        ? "You can only create leads for yourself"
        : "Choose an active employee (with Leads enabled) or manager of your company",
    403,
    { code: "OWNER_NOT_ELIGIBLE", field: "ownerId" }
  );
};

// ── Customers & products ─────────────────────────────────────────────────

const clientOwnerIds = async (caller: Caller, companyId: number): Promise<number[]> => {
  const scope = await resolveCompanyClientScope(companyId);
  scope.ownerIds.add(caller.userId);
  return Array.from(scope.ownerIds);
};

const CUSTOMER_COLUMNS = `mu."id", mu."name", mu."companyName", mu."mobile", mu."country_code" AS "countryCode", mu."email",
  mu."city", mu."state", mu."country", mu."pincode", mu."address", mu."gstNumber", mu."panNumber", mu."customer_type" AS "customerType"`;

/** Clients of the caller's company (same scope as client creation / duplicate checks). */
export const searchCustomers = async (caller: Caller, query: any) => {
  const companyId = companyOf(caller);
  const owners = await clientOwnerIds(caller, companyId);
  const search = String(query?.search ?? "").trim().slice(0, 100);
  const limit = Math.min(50, Math.max(1, Math.floor(Number(query?.limit)) || 20));
  const digits = search.replace(/\D/g, "");
  const rows = await sequelize.query(
    `SELECT ${CUSTOMER_COLUMNS}
       FROM "meeting_users" mu
      WHERE mu."user_id" IN (:owners)
        ${search ? `AND (mu."name" ILIKE :like OR mu."companyName" ILIKE :like OR mu."email" ILIKE :like
                         ${digits.length >= 3 ? `OR REGEXP_REPLACE(COALESCE(mu."mobile", ''), '[^0-9]', '', 'g') LIKE :digits` : ""})` : ""}
      ORDER BY mu."updatedAt" DESC, mu."id" DESC
      LIMIT :limit`,
    { replacements: { owners, like: `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, digits: `%${digits}%`, limit }, type: QueryTypes.SELECT }
  );
  return rows;
};

const loadCustomerInCompany = async (caller: Caller, companyId: number, customerId: number, transaction?: Transaction) => {
  const owners = await clientOwnerIds(caller, companyId);
  const [row]: any[] = await sequelize.query(
    `SELECT ${CUSTOMER_COLUMNS} FROM "meeting_users" mu WHERE mu."id" = :id AND mu."user_id" IN (:owners)`,
    { replacements: { id: customerId, owners }, type: QueryTypes.SELECT, transaction }
  );
  if (!row) throw new ServiceError("Customer not found in your company", 400, { field: "customerId", code: "CUSTOMER_NOT_FOUND" });
  return row;
};

/** Whose inventory belongs to the company: its owner, admins, plus the caller's own inventory owner. */
const inventoryOwnerIds = async (caller: Caller, companyId: number): Promise<number[]> => {
  const [company, admins, callerOwner]: [any, any[], number] = await Promise.all([
    (Company as any).findByPk(companyId, { attributes: ["adminId", "userId"] }),
    (CompanyAdmin as any).findAll({ where: { companyId }, attributes: ["adminId"] }),
    InventoryService.resolveInventoryOwnerId(caller.userId, caller.role),
  ]);
  const ids = new Set<number>([Number(callerOwner)]);
  if (company?.adminId) ids.add(Number(company.adminId));
  if (company?.userId) ids.add(Number(company.userId));
  admins.forEach((a: any) => ids.add(Number(a.adminId)));
  return Array.from(ids).filter(Boolean);
};

const PRODUCT_COLUMNS = `s."id", s."sub_category_name" AS "name", s."amount", s."gst", s."unit", s."hsnCode",
  s."CategoryId" AS "categoryId", c."category_name" AS "categoryName",
  s."trackStock", s."stockQuantity", s."allowOutOfStock", s."stockDeductOn"`;

const mapProduct = (r: any) => ({
  id: Number(r.id),
  name: r.name,
  price: r.amount != null && r.amount !== "" && Number.isFinite(Number(r.amount)) ? Number(r.amount) : 0,
  gst: r.gst != null && r.gst !== "" && Number.isFinite(Number(r.gst)) ? Number(r.gst) : null,
  unit: r.unit ?? null,
  hsnCode: r.hsnCode ?? null,
  categoryId: r.categoryId != null ? Number(r.categoryId) : null,
  categoryName: r.categoryName ?? null,
  trackStock: !!r.trackStock,
  stockQuantity: r.stockQuantity != null ? Number(r.stockQuantity) : null,
  allowOutOfStock: !!r.allowOutOfStock,
  stockDeductOn: r.stockDeductOn ?? null,
});

/** Inventory items of the caller's company (searchable) — the only products a lead may hold. */
export const searchProducts = async (caller: Caller, query: any) => {
  const companyId = companyOf(caller);
  const owners = await inventoryOwnerIds(caller, companyId);
  const search = String(query?.search ?? "").trim().slice(0, 100);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(query?.limit)) || 30));
  const rows: any[] = await sequelize.query(
    `SELECT ${PRODUCT_COLUMNS}
       FROM "sub_categories" s JOIN "categories" c ON c."id" = s."CategoryId"
      WHERE c."adminId" IN (:owners)
        ${search ? `AND (s."sub_category_name" ILIKE :like OR c."category_name" ILIKE :like)` : ""}
      ORDER BY s."sub_category_name" ASC, s."id" ASC
      LIMIT :limit`,
    { replacements: { owners, like: `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, limit }, type: QueryTypes.SELECT }
  );
  return rows.map(mapProduct);
};

const loadProductsInCompany = async (caller: Caller, companyId: number, lines: ProductLine[], transaction?: Transaction) => {
  if (!lines.length) return new Map<number, any>();
  const owners = await inventoryOwnerIds(caller, companyId);
  const ids = lines.map((l) => l.productId);
  const rows: any[] = await sequelize.query(
    `SELECT ${PRODUCT_COLUMNS}
       FROM "sub_categories" s JOIN "categories" c ON c."id" = s."CategoryId"
      WHERE s."id" IN (:ids) AND c."adminId" IN (:owners)`,
    { replacements: { ids, owners }, type: QueryTypes.SELECT, transaction }
  );
  const found = new Map(rows.map((r) => [Number(r.id), mapProduct(r)]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    throw new ServiceError("Some products are not in your company's inventory", 400, { field: "products", code: "PRODUCT_NOT_FOUND", productIds: missing });
  }
  return found;
};

const replaceProducts = async (leadId: number, lines: ProductLine[], products: Map<number, any>, transaction: Transaction) => {
  await LeadProduct.destroy({ where: { leadId }, transaction });
  if (!lines.length) return;
  await LeadProduct.bulkCreate(
    lines.map((l) => ({ leadId, productId: l.productId, productName: products.get(l.productId)?.name ?? `Item #${l.productId}`, quantity: l.quantity })),
    { transaction }
  );
};

// ── History ──────────────────────────────────────────────────────────────

const addHistory = (
  lead: { id: number; companyId: number },
  event: LeadEvent,
  changedBy: number,
  oldValue: string | null,
  newValue: string | null,
  meta: Record<string, any> | null,
  transaction: Transaction
) =>
  LeadHistory.create(
    { leadId: lead.id, companyId: lead.companyId, event, oldValue, newValue, changedBy, meta, changedAt: new Date() } as any,
    { transaction }
  );

// ── Notifications ────────────────────────────────────────────────────────

const notifyOwner = async (
  event: "lead_assigned" | "lead_moved",
  leadId: number,
  customerName: string,
  newOwnerId: number,
  actor: Caller,
  previousOwnerId: number | null = null
) => {
  // Nobody is told about their own action.
  if (newOwnerId === actor.userId) return;
  try {
    const ids = [actor.userId, ...(previousOwnerId ? [previousOwnerId] : [])];
    const people: any[] = await sequelize.query(`SELECT "id", "firstName", "lastName", "email" FROM "users" WHERE "id" IN (:ids)`, {
      replacements: { ids }, type: QueryTypes.SELECT,
    });
    const byId = new Map(people.map((p) => [Number(p.id), p]));
    const by = fullName(byId.get(actor.userId));
    const prevName = previousOwnerId ? fullName(byId.get(previousOwnerId)) : null;
    const at = new Date().toISOString();
    const data = {
      leadId: String(leadId),
      event,
      customerName,
      newOwnerId: String(newOwnerId),
      previousOwnerId: previousOwnerId ? String(previousOwnerId) : "",
      previousOwnerName: prevName ?? "",
      actorId: String(actor.userId),
      actorName: by,
      at,
    };
    const title = event === "lead_moved" ? "Lead Moved To You" : "New Lead Assigned";
    const body =
      event === "lead_moved"
        ? `${by} moved the lead for ${customerName} to you${prevName && previousOwnerId !== actor.userId ? ` (from ${prevName})` : ""}.`
        : `${by} assigned you a new lead: ${customerName}.`;
    await sendNotification({ receiverId: newOwnerId, senderId: actor.userId, type: NotificationType.LEAD, title, body, data });
  } catch (e: any) {
    console.error("lead: notify failed:", e?.message || e);
  }
};

const customerLabel = (c: any) => String(c?.companyName || c?.name || "a customer");

// ── Read ─────────────────────────────────────────────────────────────────

const LIST_SELECT = `
  l."id", l."status", l."source", l."notes", l."nextFollowUpDate", l."createdAt", l."updatedAt", l."wonAt",
  l."ownerId", l."customerId", l."createdBy", l."salesOrderId", l."companyId",
  mu."name" AS "contactPerson", mu."companyName" AS "customerCompany", mu."mobile" AS "phone",
  mu."country_code" AS "countryCode", mu."email" AS "customerEmail", mu."city" AS "customerCity",
  ou."firstName" AS "ownerFirstName", ou."lastName" AS "ownerLastName", ou."email" AS "ownerEmail", ou."role" AS "ownerRole",
  q."quotationNumber" AS "salesOrderNumber", q."status" AS "salesOrderStatus",
  ${orderValueSql("q")} AS "orderValue",
  (SELECT COUNT(*) FROM "lead_products" lp WHERE lp."leadId" = l."id")::int AS "productCount"`;

// Total of a sale order: the shared definition (modules/shared/saleOrderValue).

const FROM_JOINS = `
  FROM "leads" l
  JOIN "meeting_users" mu ON mu."id" = l."customerId"
  JOIN "users" ou ON ou."id" = l."ownerId"
  LEFT JOIN "quotations" q ON q."id" = l."salesOrderId"`;

const buildWhere = (scope: Scope, f: ListFilters, today: string) => {
  const clauses = [`l."companyId" = :companyId`];
  const replacements: Record<string, any> = { companyId: scope.companyId, today };
  if (scope.ownerIds !== null) {
    clauses.push(`l."ownerId" IN (:scopeOwners)`);
    replacements.scopeOwners = scope.ownerIds.length ? scope.ownerIds : [0];
  }
  if (f.ownerId) {
    clauses.push(`l."ownerId" = :ownerId`);
    replacements.ownerId = f.ownerId;
  }
  if (f.statuses?.length) {
    clauses.push(`l."status" IN (:statuses)`);
    replacements.statuses = f.statuses;
  }
  if (f.source) {
    clauses.push(`l."source" = :source`);
    replacements.source = f.source;
  }
  if (f.from) {
    clauses.push(`(l."createdAt" AT TIME ZONE 'Asia/Kolkata')::date >= :from`);
    replacements.from = f.from;
  }
  if (f.to) {
    clauses.push(`(l."createdAt" AT TIME ZONE 'Asia/Kolkata')::date <= :to`);
    replacements.to = f.to;
  }
  if (f.followUp) {
    clauses.push(`l."status" IN ('new', 'contacted', 'interested')`);
    clauses.push(followUpClause(f.followUp));
  }
  if (f.order) {
    // Won leads by the state of their sale order (dead = cancelled / deleted / rejected; none = no order row).
    clauses.push(`l."status" = 'won'`);
    // live = a real sale: not cancelled / deleted / rejected and not a draft.
    const st = `COALESCE(o."status"::text, '')`;
    const orderIs = {
      active: `${st} NOT IN ('cancelled', 'deleted', 'rejected', 'draft')`,
      draft: `${st} = 'draft'`,
      cancelled: `${st} IN ('cancelled', 'deleted', 'rejected')`,
    };
    clauses.push(
      f.order === "none"
        ? `NOT EXISTS (SELECT 1 FROM "quotations" o WHERE o."id" = l."salesOrderId")`
        : `EXISTS (SELECT 1 FROM "quotations" o WHERE o."id" = l."salesOrderId" AND ${orderIs[f.order]})`
    );
  }
  if (f.stuck) {
    // Open leads whose last activity (latest history entry, else creation) is N+ days old.
    clauses.push(`l."status" IN ('new', 'contacted', 'interested')`);
    clauses.push(
      `COALESCE((SELECT MAX(h."changedAt") FROM "lead_history" h WHERE h."leadId" = l."id"), l."createdAt") < NOW() - (:stuckDays * INTERVAL '1 day')`
    );
    replacements.stuckDays = f.stuck;
  }
  if (f.search) {
    const digits = f.search.replace(/\D/g, "");
    replacements.like = `%${f.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const parts = [`mu."name" ILIKE :like`, `mu."companyName" ILIKE :like`, `mu."email" ILIKE :like`];
    if (digits.length >= 3) {
      parts.push(`REGEXP_REPLACE(COALESCE(mu."mobile", ''), '[^0-9]', '', 'g') LIKE :digits`);
      replacements.digits = `%${digits}%`;
    }
    clauses.push(`(${parts.join(" OR ")})`);
  }
  return { where: clauses.join(" AND "), replacements };
};

const mapListRow = (r: any) => ({
  id: Number(r.id),
  status: r.status,
  statusLabel: STATUS_LABELS[r.status as LeadStatus] ?? r.status,
  source: r.source,
  sourceLabel: r.source ? SOURCE_LABELS[r.source as keyof typeof SOURCE_LABELS] : null,
  notes: r.notes,
  nextFollowUpDate: r.nextFollowUpDate,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  wonAt: r.wonAt,
  customerId: Number(r.customerId),
  customerName: r.customerCompany || r.contactPerson,
  contactPerson: r.contactPerson,
  phone: r.phone,
  countryCode: r.countryCode,
  customerEmail: r.customerEmail,
  customerCity: r.customerCity,
  owner: { id: Number(r.ownerId), name: fullName({ firstName: r.ownerFirstName, lastName: r.ownerLastName, email: r.ownerEmail }), role: r.ownerRole },
  productCount: Number(r.productCount) || 0,
  salesOrder: r.salesOrderId
    ? { id: Number(r.salesOrderId), number: r.salesOrderNumber, status: r.salesOrderStatus, totalValue: Number(r.orderValue) || 0 }
    : null,
});

export const listLeads = async (caller: Caller, query: any, mineOnly = false) => {
  const scope = await scopeOf(caller);
  const filters = parseListFilters(query);
  if (mineOnly) scope.ownerIds = [caller.userId];
  const { where, replacements } = buildWhere(scope, filters, todayIST());
  const offset = (filters.page - 1) * filters.limit;
  const [rows, [countRow]]: [any[], any[]] = await Promise.all([
    sequelize.query(`SELECT ${LIST_SELECT} ${FROM_JOINS} WHERE ${where} ORDER BY l."createdAt" DESC, l."id" DESC LIMIT :limit OFFSET :offset`, {
      replacements: { ...replacements, limit: filters.limit, offset }, type: QueryTypes.SELECT,
    }),
    sequelize.query(`SELECT COUNT(*)::int AS "total" ${FROM_JOINS} WHERE ${where}`, { replacements, type: QueryTypes.SELECT }),
  ]);
  const total = Number(countRow?.total) || 0;
  return {
    items: rows.map(mapListRow),
    pagination: { page: filters.page, limit: filters.limit, total, totalPages: Math.ceil(total / filters.limit) },
  };
};

/** The lead row if the caller may see it, else 404 (never reveals other companies' / teams' leads). */
const findVisibleLead = async (caller: Caller, leadId: number, transaction?: Transaction, lock = false): Promise<Lead> => {
  const id = parsePositiveId(leadId, "lead id");
  const scope = await scopeOf(caller);
  const lead = await Lead.findOne({
    where: { id, companyId: scope.companyId },
    transaction,
    ...(lock && transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (!lead || !inScope(scope, lead.ownerId)) throw new ServiceError("Lead not found", 404);
  return lead;
};

const permissionsFor = async (caller: Caller, lead: { status: string; salesOrderId: number | null }, orderStatus?: unknown) => {
  const closed = !!lead.salesOrderId;
  const [mayUpdate, mayMove] = await Promise.all(
    ["update", "move"].map((a) => userHasPermission(caller.userId, caller.role, "lead", a))
  );
  const editable = !closed && mayUpdate;
  return {
    canEdit: editable,
    canChangeStatus: editable,
    canMove: !closed && mayMove && (isAdmin(caller) || isManager(caller)),
    // Closed leads stay locked, except a Won lead whose order is dead may get a new one.
    canCreateSalesOrder: editable || (mayUpdate && mayReorder(lead.status, lead.salesOrderId, orderStatus)),
    allowedStatuses: !editable ? [] : MANUAL_STATUSES.filter((s) => s !== lead.status),
  };
};

export const getLeadDetails = async (caller: Caller, leadId: number) => {
  const lead = await findVisibleLead(caller, leadId);
  const [[row], products, history, customer]: [any[], any[], any[], any[]] = await Promise.all([
    sequelize.query(
      `SELECT ${LIST_SELECT}, cu."firstName" AS "creatorFirstName", cu."lastName" AS "creatorLastName", cu."email" AS "creatorEmail",
              q."createdAt" AS "salesOrderCreatedAt"
         ${FROM_JOINS} LEFT JOIN "users" cu ON cu."id" = l."createdBy"
        WHERE l."id" = :id`,
      { replacements: { id: lead.id }, type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT lp."id" AS "lineId", lp."productId", lp."productName", lp."quantity", ${PRODUCT_COLUMNS}
         FROM "lead_products" lp
         LEFT JOIN "sub_categories" s ON s."id" = lp."productId"
         LEFT JOIN "categories" c ON c."id" = s."CategoryId"
        WHERE lp."leadId" = :id ORDER BY lp."id" ASC`,
      { replacements: { id: lead.id }, type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT h."id", h."event", h."oldValue", h."newValue", h."changedAt", h."meta", h."changedBy",
              u."firstName", u."lastName", u."email"
         FROM "lead_history" h LEFT JOIN "users" u ON u."id" = h."changedBy"
        WHERE h."leadId" = :id ORDER BY h."changedAt" ASC, h."id" ASC`,
      { replacements: { id: lead.id }, type: QueryTypes.SELECT }
    ),
    sequelize.query(`SELECT ${CUSTOMER_COLUMNS} FROM "meeting_users" mu WHERE mu."id" = :cid`, {
      replacements: { cid: lead.customerId }, type: QueryTypes.SELECT,
    }),
  ]);

  // Owner names for MOVED rows.
  const ownerIds = new Set<number>();
  history.forEach((h) => {
    if (h.event !== "MOVED") return;
    [h.oldValue, h.newValue].forEach((v) => /^\d+$/.test(String(v ?? "")) && ownerIds.add(Number(v)));
  });
  const ownerNames = new Map<number, string>();
  if (ownerIds.size) {
    const people: any[] = await sequelize.query(`SELECT "id", "firstName", "lastName", "email" FROM "users" WHERE "id" IN (:ids)`, {
      replacements: { ids: Array.from(ownerIds) }, type: QueryTypes.SELECT,
    });
    people.forEach((p) => ownerNames.set(Number(p.id), fullName(p)));
  }
  const label = (event: string, v: any) =>
    v == null ? null : event === "MOVED" ? ownerNames.get(Number(v)) ?? `User #${v}` : event === "STATUS_CHANGE" ? STATUS_LABELS[v as LeadStatus] ?? v : v;

  const base = mapListRow(row);
  return {
    ...base,
    companyId: lead.companyId,
    customer: customer[0] ?? null,
    createdBy: row.createdBy ? { id: Number(row.createdBy), name: fullName({ firstName: row.creatorFirstName, lastName: row.creatorLastName, email: row.creatorEmail }) } : null,
    salesOrder: base.salesOrder ? { ...base.salesOrder, createdAt: row.salesOrderCreatedAt } : null,
    products: products.map((p) => {
      const inv = p.id != null ? mapProduct(p) : null;
      return {
        lineId: Number(p.lineId),
        productId: p.productId != null ? Number(p.productId) : null,
        name: inv?.name ?? p.productName,
        quantity: Number(p.quantity),
        price: inv?.price ?? null,
        gst: inv?.gst ?? null,
        unit: inv?.unit ?? null,
        categoryId: inv?.categoryId ?? null,
        categoryName: inv?.categoryName ?? null,
        inInventory: !!inv,
        trackStock: inv?.trackStock ?? false,
        stockQuantity: inv?.stockQuantity ?? null,
        allowOutOfStock: inv?.allowOutOfStock ?? false,
        lineValue: inv ? Math.round(inv.price * Number(p.quantity) * 100) / 100 : null,
      };
    }),
    history: history.map((h) => ({
      id: Number(h.id),
      event: h.event,
      oldValue: h.oldValue,
      newValue: h.newValue,
      oldLabel: label(h.event, h.oldValue),
      newLabel: label(h.event, h.newValue),
      changedAt: h.changedAt,
      changedBy: h.changedBy ? { id: Number(h.changedBy), name: fullName(h) } : null,
      meta: h.meta ?? null,
    })),
    permissions: await permissionsFor(caller, lead, row?.salesOrderStatus),
  };
};

// ── Create / edit ────────────────────────────────────────────────────────

const lockKeys = async (keys: string[], transaction: Transaction) => {
  for (const key of Array.from(new Set(keys)).sort()) {
    await sequelize.query("SELECT pg_advisory_xact_lock(hashtext(:key))", { replacements: { key }, transaction });
  }
};

export const createLead = async (caller: Caller, body: any) => {
  const companyId = companyOf(caller);
  if (body?.customerId === undefined || body?.customerId === null || body?.customerId === "") {
    throw new ServiceError("Customer is required", 400, { field: "customerId" });
  }
  const customerId = parsePositiveId(body.customerId, "customerId");
  const source = parseSource(body?.source);
  if (source === "qr_scan") throw new ServiceError("QR scan leads come only from a digital card", 400, { field: "source" });
  const notes = parseNotes(body?.notes);
  const nextFollowUpDate = parseFollowUpDate(body?.nextFollowUpDate);
  const lines = parseProducts(body?.products);
  const requestKey = body?.requestKey ? String(body.requestKey).trim().slice(0, 64) || null : null;

  // Owner: employee → always themself; manager → themself unless chosen; admin → must choose.
  let ownerId: number;
  const ownerRaw = body?.ownerId;
  if (isEmployee(caller)) {
    if (ownerRaw !== undefined && ownerRaw !== null && ownerRaw !== "" && Number(ownerRaw) !== caller.userId) {
      throw new ServiceError("You can only create leads for yourself", 403, { field: "ownerId" });
    }
    ownerId = caller.userId;
  } else if (isManager(caller)) {
    ownerId = ownerRaw === undefined || ownerRaw === null || ownerRaw === "" ? caller.userId : parsePositiveId(ownerRaw, "ownerId");
  } else {
    if (ownerRaw === undefined || ownerRaw === null || ownerRaw === "") throw new ServiceError("Choose who owns this lead", 400, { field: "ownerId" });
    ownerId = parsePositiveId(ownerRaw, "ownerId");
  }
  if (!isEmployee(caller)) await assertEligibleOwner(caller, ownerId);

  const customer = await loadCustomerInCompany(caller, companyId, customerId);
  const products = await loadProductsInCompany(caller, companyId, lines);

  const lead = await sequelize.transaction(async (transaction) => {
    // Same customer + owner can't get two open leads for the same product,
    // even from two simultaneous taps; a re-sent request (same requestKey) returns the first.
    await lockKeys([`lead:${companyId}:${customerId}:${ownerId}`, ...(requestKey ? [`lead-key:${companyId}:${requestKey}`] : [])], transaction);
    if (requestKey) {
      const same = await Lead.findOne({ where: { companyId, requestKey }, transaction });
      if (same) return { lead: same, replay: true };
    }
    const open = await Lead.findAll({
      where: { companyId, customerId, ownerId, status: OPEN_STATUSES },
      order: [["id", "DESC"]],
      transaction,
    });
    const openProducts = open.length ? await LeadProduct.findAll({ where: { leadId: open.map((l) => l.id) }, transaction }) : [];
    const duplicate = findDuplicateLead(
      lines.map((l) => l.productId),
      open.map((l) => ({
        id: l.id,
        productIds: openProducts.filter((p) => p.leadId === l.id && p.productId != null).map((p) => Number(p.productId)),
      }))
    );
    if (duplicate) {
      const names = duplicate.sharedProductIds.map((id) => products.get(id)?.name).filter(Boolean).join(", ");
      throw new ServiceError(
        names
          ? `This customer already has an open lead for ${names}. Edit that lead to change the quantity.`
          : "This customer already has an open lead. Edit that lead, or add a different product to create a new one.",
        409,
        { code: "DUPLICATE_OPEN_LEAD", leadId: duplicate.leadId, productIds: duplicate.sharedProductIds }
      );
    }
    const created = await Lead.create(
      { companyId, ownerId, customerId, createdBy: caller.userId, source, notes, nextFollowUpDate, status: "new", requestKey } as any,
      { transaction }
    );
    await replaceProducts(created.id, lines, products, transaction);
    await addHistory(created, "CREATED", caller.userId, null, "new", { ownerId, source, productCount: lines.length }, transaction);
    return { lead: created, replay: false };
  });

  if (!lead.replay) await notifyOwner("lead_assigned", lead.lead.id, customerLabel(customer), ownerId, caller);
  return { lead: await getLeadDetails(caller, lead.lead.id), created: !lead.replay };
};

export const updateLead = async (caller: Caller, leadId: number, body: any) => {
  assertOnlyEditableFields(body);
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  const existing = await findVisibleLead(caller, leadId);
  const companyId = existing.companyId;

  const changes: Record<string, any> = {};
  if (has("source")) {
    changes.source = parseSource(body.source);
    // A QR lead may keep its source; no other lead can be given it.
    if (changes.source === "qr_scan" && existing.source !== "qr_scan") {
      throw new ServiceError("QR scan leads come only from a digital card", 400, { field: "source" });
    }
  }
  if (has("notes")) changes.notes = parseNotes(body.notes);
  if (has("nextFollowUpDate")) {
    // Keeping the date it already has is fine even once it's past.
    changes.nextFollowUpDate =
      body.nextFollowUpDate && body.nextFollowUpDate === existing.nextFollowUpDate ? existing.nextFollowUpDate : parseFollowUpDate(body.nextFollowUpDate);
  }
  const lines = has("products") ? parseProducts(body.products) : null;
  const products = lines ? await loadProductsInCompany(caller, companyId, lines) : null;

  await sequelize.transaction(async (transaction) => {
    const lead = await findVisibleLead(caller, leadId, transaction, true);
    assertNotClosed(lead);

    const changed: Record<string, { from: any; to: any }> = {};
    for (const [k, v] of Object.entries(changes)) {
      const before = (lead as any)[k] ?? null;
      if (String(before ?? "") !== String(v ?? "")) changed[k] = { from: before, to: v };
    }
    if (lines && products) {
      const beforeRows = await LeadProduct.findAll({ where: { leadId: lead.id }, order: [["id", "ASC"]], transaction });
      const before = beforeRows.map((r) => `${r.productName} × ${Number(r.quantity)}`);
      const after = lines.map((l) => `${products.get(l.productId)?.name} × ${l.quantity}`);
      if (before.join("|") !== after.join("|")) {
        changed.products = { from: before, to: after };
        await replaceProducts(lead.id, lines, products, transaction);
      }
    }
    if (!Object.keys(changed).length) return;
    const fields = Object.keys(changed).filter((k) => k !== "products");
    if (fields.length) {
      await lead.update(Object.fromEntries(fields.map((k) => [k, changes[k]])), { transaction });
    } else {
      // Only the products changed — still bump the lead's updatedAt.
      lead.changed("updatedAt", true);
      await lead.save({ transaction });
    }
    await addHistory(lead, "UPDATED", caller.userId, null, Object.keys(changed).join(", "), { changes: changed }, transaction);
  });
  return getLeadDetails(caller, leadId);
};

export const changeStatus = async (caller: Caller, leadId: number, body: any) => {
  const next = parseManualStatus(body?.status);
  await sequelize.transaction(async (transaction) => {
    const lead = await findVisibleLead(caller, leadId, transaction, true);
    assertNotClosed(lead);
    assertStatusChange(lead.status, next);
    const prev = lead.status;
    // Optional, additive: a follow-up date set together with an open status.
    const followUp = followUpForStatusChange(next, body?.nextFollowUpDate);
    await lead.update(
      { status: next, wonAt: next === "won" ? new Date() : null, ...(followUp !== undefined ? { nextFollowUpDate: followUp } : {}) },
      { transaction }
    );
    const note = parseNotes(body?.note);
    const meta = { ...(note ? { note } : {}), ...(followUp !== undefined ? { nextFollowUpDate: followUp } : {}) };
    await addHistory(lead, "STATUS_CHANGE", caller.userId, prev, next, Object.keys(meta).length ? meta : null, transaction);
  });
  return getLeadDetails(caller, leadId);
};

export const moveLead = async (caller: Caller, leadId: number, body: any) => {
  if (!isAdmin(caller) && !isManager(caller)) throw new ServiceError("Only an admin or manager can move leads", 403);
  const targetId = parsePositiveId(body?.ownerId ?? body?.newOwnerId, "ownerId");
  await findVisibleLead(caller, leadId); // 404 before revealing anything about owners
  await assertEligibleOwner(caller, targetId);
  const reason = parseNotes(body?.reason);

  const result = await sequelize.transaction(async (transaction) => {
    const lead = await findVisibleLead(caller, leadId, transaction, true);
    assertNotClosed(lead);
    if (lead.ownerId === targetId) throw new ServiceError("The lead already belongs to this person", 400, { code: "SAME_OWNER" });
    const prevOwner = lead.ownerId;
    await lead.update({ ownerId: targetId }, { transaction });
    await addHistory(lead, "MOVED", caller.userId, String(prevOwner), String(targetId), reason ? { reason } : null, transaction);
    return { prevOwner, customerId: lead.customerId };
  });

  const [customer]: any[] = await sequelize.query(`SELECT "name", "companyName" FROM "meeting_users" WHERE "id" = :id`, {
    replacements: { id: result.customerId }, type: QueryTypes.SELECT,
  });
  await notifyOwner("lead_moved", Number(leadId), customerLabel(customer), targetId, caller, result.prevOwner);
  return getLeadDetails(caller, leadId);
};

// ── Dashboard ────────────────────────────────────────────────────────────

const PERF_PAGE_SIZE = 10;
const pageOf = (page: number, limit: number, total: number) => {
  const totalPages = Math.ceil(total / limit);
  return { page, limit, total, totalPages, hasPrev: page > 1, hasNext: page < totalPages };
};

// Won leads split by their sale order (q = the joined order): live (a real
// sale — not cancelled / deleted / rejected, not a draft) / draft /
// cancelled-deleted-rejected / no order; plus the value of the live orders.
const WON_BREAKDOWN_SQL = `
  COUNT(*) FILTER (WHERE l."status" = 'won' AND q."id" IS NOT NULL AND COALESCE(q."status"::text, '') NOT IN ('cancelled', 'deleted', 'rejected', 'draft'))::int AS "wonActive",
  COUNT(*) FILTER (WHERE l."status" = 'won' AND q."id" IS NOT NULL AND q."status"::text = 'draft')::int AS "wonDraft",
  COALESCE(SUM(CASE WHEN l."status" = 'won' AND q."id" IS NOT NULL AND COALESCE(q."status"::text, '') NOT IN ('cancelled', 'deleted', 'rejected', 'draft') THEN ${orderValueSql("q")} ELSE 0 END), 0)::float AS "orderValueLive",
  COUNT(*) FILTER (WHERE l."status" = 'won' AND q."id" IS NOT NULL AND COALESCE(q."status"::text, '') IN ('cancelled', 'deleted', 'rejected'))::int AS "wonCancelled",
  COUNT(*) FILTER (WHERE l."status" = 'won' AND q."id" IS NULL)::int AS "wonNoOrder"`;

const breakdownOf = (r: any) => ({
  active: Number(r?.wonActive) || 0,
  draft: Number(r?.wonDraft) || 0,
  cancelled: Number(r?.wonCancelled) || 0,
  none: Number(r?.wonNoOrder) || 0,
});

// Allowed ?perfSort= keys → SQL (aliases of the performance query).
const PERF_SORTS: Record<string, string> = {
  total: `"total"`,
  open: `"open"`,
  won: `"won"`,
  live: `"wonActive"`,
  lost: `"lost"`,
  conversion: `(COUNT(*) FILTER (WHERE l."status" = 'won' AND q."id" IS NOT NULL AND COALESCE(q."status"::text, '') NOT IN ('cancelled', 'deleted', 'rejected', 'draft'))::float / NULLIF(COUNT(*), 0))`,
  orderValue: `"orderValue"`,
};

const STUCK_DAYS = 7;

/**
 * Manager Lead Dashboard extras, all for the same scope and filters as the
 * cards: previous period (same length, only when both dates are set), trend
 * (created per day/week, and won by the date it was won), by source, stuck
 * open leads (no activity for STUCK_DAYS+) and average days to win.
 */
const getManagerInsights = async (scope: Scope, filters: ListFilters, today: string, total: number, won: ReturnType<typeof breakdownOf>) => {
  const { where, replacements } = buildWhere(scope, filters, today);
  const prev = previousPeriod(filters.from, filters.to);
  const stuckW = buildWhere(scope, { ...filters, stuck: STUCK_DAYS }, today);

  const [[minRow], sourceRows, [stuckRow], [winRow], prevRows] = await Promise.all([
    filters.from
      ? Promise.resolve([{ first: filters.from }])
      : sequelize.query(`SELECT TO_CHAR(MIN((l."createdAt" AT TIME ZONE 'Asia/Kolkata')::date), 'YYYY-MM-DD') AS "first" FROM "leads" l WHERE ${where}`, { replacements, type: QueryTypes.SELECT }),
    sequelize.query(
      `SELECT l."source", COUNT(*)::int AS "total", COUNT(*) FILTER (WHERE l."status" = 'won')::int AS "won", ${WON_BREAKDOWN_SQL}
         FROM "leads" l LEFT JOIN "quotations" q ON q."id" = l."salesOrderId"
        WHERE ${where} GROUP BY l."source" ORDER BY "total" DESC`,
      { replacements, type: QueryTypes.SELECT }
    ),
    sequelize.query(`SELECT COUNT(*)::int AS "count" FROM "leads" l WHERE ${stuckW.where}`, { replacements: stuckW.replacements, type: QueryTypes.SELECT }),
    sequelize.query(
      `SELECT ROUND(AVG(EXTRACT(EPOCH FROM (l."wonAt" - l."createdAt")) / 86400)::numeric, 1)::float AS "avgDays", COUNT(*)::int AS "n"
         FROM "leads" l WHERE ${where} AND l."status" = 'won' AND l."wonAt" IS NOT NULL`,
      { replacements, type: QueryTypes.SELECT }
    ),
    prev
      ? (async () => {
          const pw = buildWhere(scope, { ...filters, from: prev.from, to: prev.to }, today);
          return sequelize.query(
            `SELECT COUNT(*)::int AS "total", COUNT(*) FILTER (WHERE l."status" = 'won')::int AS "won",
                    COALESCE(SUM(CASE WHEN l."status" = 'won' AND q."status" NOT IN ('cancelled', 'deleted', 'rejected') THEN ${orderValueSql("q")} ELSE 0 END), 0)::float AS "orderValue",
                    ${WON_BREAKDOWN_SQL}
               FROM "leads" l LEFT JOIN "quotations" q ON q."id" = l."salesOrderId" WHERE ${pw.where}`,
            { replacements: pw.replacements, type: QueryTypes.SELECT }
          );
        })()
      : Promise.resolve([]),
  ]);

  // Trend over the range (All time = first lead in scope → today).
  const tFrom = (minRow as any)?.first || today;
  const tTo = filters.to || today;
  const unit = trendBucket(tFrom, tTo);
  const trendRows: any[] = total
    ? await sequelize.query(
        `WITH f AS (SELECT l."createdAt", l."wonAt", l."status" FROM "leads" l WHERE ${where})
         SELECT TO_CHAR(b, 'YYYY-MM-DD') AS "bucket",
                (SELECT COUNT(*) FROM f WHERE DATE_TRUNC('${unit}', (f."createdAt" AT TIME ZONE 'Asia/Kolkata')) = b)::int AS "created",
                (SELECT COUNT(*) FROM f WHERE f."status" = 'won' AND f."wonAt" IS NOT NULL
                    AND DATE_TRUNC('${unit}', (f."wonAt" AT TIME ZONE 'Asia/Kolkata')) = b)::int AS "won"
           FROM GENERATE_SERIES(DATE_TRUNC('${unit}', CAST(:tFrom AS date)), DATE_TRUNC('${unit}', CAST(:tTo AS date)), INTERVAL '1 ${unit}') AS b
          ORDER BY b`,
        { replacements: { ...replacements, tFrom, tTo }, type: QueryTypes.SELECT }
      )
    : [];

  const p = (prevRows as any[])[0];
  return {
    stuckDays: STUCK_DAYS,
    stuck: Number((stuckRow as any)?.count) || 0,
    avgDaysToWin: (winRow as any)?.n ? Number((winRow as any).avgDays) : null,
    trend: { unit, from: tFrom, to: tTo, points: trendRows.map((r) => ({ date: r.bucket, created: Number(r.created), won: Number(r.won) })) },
    bySource: (sourceRows as any[]).map((r) => {
      const b = breakdownOf(r);
      return {
        source: r.source ?? null,
        label: r.source ? SOURCE_LABELS[r.source as keyof typeof SOURCE_LABELS] ?? r.source : "Not set",
        total: Number(r.total),
        won: Number(r.won),
        wonActive: b.active,
        conversionRate: confirmedConversion(b.active, Number(r.total)),
      };
    }),
    previous: prev && p
      ? {
          from: prev.from,
          to: prev.to,
          days: prev.days,
          total: Number(p.total),
          won: Number(p.won),
          wonActive: Number(p.wonActive) || 0,
          conversionRate: confirmedConversion(Number(p.wonActive) || 0, Number(p.total)),
          orderValue: Math.round((Number(p.orderValueLive) || 0) * 100) / 100,
        }
      : null,
    change: prev && p
      ? {
          total: changePercent(total, Number(p.total)),
          wonActive: changePercent(won.active, Number(p.wonActive) || 0),
        }
      : null,
  };
};

/**
 * Everyone in the caller's scope who owns at least one lead (any date or
 * source) — the dashboard's owner filter. Admin: company; manager: self +
 * team; employee: self.
 */
export const getDashboardOwners = async (caller: Caller) => {
  const scope = await scopeOf(caller);
  const { where, replacements } = buildWhere(scope, { statuses: null, ownerId: null, source: null, from: null, to: null, search: null, followUp: null, page: 1, limit: 1 }, todayIST());
  const rows: any[] = await sequelize.query(
    `SELECT u."id", u."firstName", u."lastName", u."email", u."role", COUNT(*)::int AS "leads"
       FROM "leads" l JOIN "users" u ON u."id" = l."ownerId"
      WHERE ${where}
      GROUP BY u."id", u."firstName", u."lastName", u."email", u."role"
      ORDER BY u."firstName" ASC, u."lastName" ASC, u."id" ASC`,
    { replacements, type: QueryTypes.SELECT }
  );
  return rows.map((r) => ({ id: Number(r.id), name: fullName(r), role: r.role, leads: Number(r.leads) }));
};

export const getDashboard = async (caller: Caller, query: any, mineOnly = false) => {
  const scope = await scopeOf(caller);
  if (mineOnly) scope.ownerIds = [caller.userId];
  const filters = parseListFilters({
    ...query, status: undefined, search: undefined, followUp: undefined, order: undefined, stuck: undefined, page: 1, limit: 1,
  });
  const today = todayIST();
  const { where, replacements } = buildWhere(scope, filters, today);
  // Manager (team view): conversion counts only won leads whose sale order is
  // live, and the page gets the extra insights block. Admin / employee / the
  // "mine" view keep the existing rules and shape.
  const managerView = isManager(caller) && !mineOnly;
  // Confirmed-order conversion: the manager team view, or ?conversion=confirmed
  // (web employee dashboard). Without the flag the old rule stays (mobile).
  const confirmedRule = usesConfirmedConversion(managerView, query);
  // Manager: order value = live (non-draft) orders only, so sort by that too.
  const perfSort = managerView && query?.perfSort === "orderValue" ? `"orderValueLive"` : PERF_SORTS[String(query?.perfSort ?? "")] ?? null;
  const perfDir = String(query?.perfDir ?? "").toLowerCase() === "asc" ? "ASC" : "DESC";
  // Employee performance is paged only when the caller asks (?perfPage=N, 10
  // rows a page); without it the full list is returned as before (mobile).
  const perfPaged = query?.perfPage !== undefined && query?.perfPage !== "";
  const perfPage = Math.max(1, Math.floor(Number(query?.perfPage)) || 1);
  const showPerf = !(isEmployee(caller) || mineOnly);

  const [statusRows, [totals], perfRows, perfCount]: [any[], any[], any[], any[]] = await Promise.all([
    sequelize.query(`SELECT l."status", COUNT(*)::int AS "count" FROM "leads" l WHERE ${where} GROUP BY l."status"`, {
      replacements, type: QueryTypes.SELECT,
    }),
    // One row per lead (salesOrderId is unique), so no join can double a total.
    sequelize.query(
      `SELECT
         COALESCE(SUM(CASE WHEN l."status" = 'won' AND q."status" NOT IN ('cancelled', 'deleted', 'rejected') THEN ${orderValueSql("q")} ELSE 0 END), 0)::float AS "orderValue",
         COUNT(*) FILTER (WHERE l."status" IN ('new', 'contacted', 'interested') AND l."nextFollowUpDate" = :today)::int AS "dueToday",
         COUNT(*) FILTER (WHERE l."status" IN ('new', 'contacted', 'interested') AND l."nextFollowUpDate" < :today)::int AS "overdue",
         COUNT(*) FILTER (WHERE l."status" IN ('new', 'contacted', 'interested') AND l."nextFollowUpDate" IS NULL)::int AS "noFollowUp",
         ${WON_BREAKDOWN_SQL}
       FROM "leads" l LEFT JOIN "quotations" q ON q."id" = l."salesOrderId"
       WHERE ${where}`,
      { replacements, type: QueryTypes.SELECT }
    ),
    !showPerf
      ? Promise.resolve([])
      : sequelize.query(
          `SELECT l."ownerId", u."firstName", u."lastName", u."email", u."role",
                  COUNT(*)::int AS "total",
                  COUNT(*) FILTER (WHERE l."status" = 'won')::int AS "won",
                  COUNT(*) FILTER (WHERE l."status" = 'lost')::int AS "lost",
                  COUNT(*) FILTER (WHERE l."status" IN ('new', 'contacted', 'interested'))::int AS "open",
                  COALESCE(SUM(CASE WHEN l."status" = 'won' AND q."status" NOT IN ('cancelled', 'deleted', 'rejected') THEN ${orderValueSql("q")} ELSE 0 END), 0)::float AS "orderValue",
                  ${WON_BREAKDOWN_SQL}
             FROM "leads" l JOIN "users" u ON u."id" = l."ownerId" LEFT JOIN "quotations" q ON q."id" = l."salesOrderId"
            WHERE ${where}
            GROUP BY l."ownerId", u."firstName", u."lastName", u."email", u."role"
            ORDER BY ${perfSort ? `${perfSort} ${perfDir}, ` : ""}"won" DESC, "total" DESC, l."ownerId" ASC
            ${perfPaged ? "LIMIT :perfLimit OFFSET :perfOffset" : ""}`,
          { replacements: { ...replacements, perfLimit: PERF_PAGE_SIZE, perfOffset: (perfPage - 1) * PERF_PAGE_SIZE }, type: QueryTypes.SELECT }
        ),
    showPerf && perfPaged
      ? sequelize.query(`SELECT COUNT(DISTINCT l."ownerId")::int AS "total" FROM "leads" l JOIN "users" u ON u."id" = l."ownerId" WHERE ${where}`, { replacements, type: QueryTypes.SELECT })
      : Promise.resolve([]),
  ]);

  const counts: Record<LeadStatus, number> = { new: 0, contacted: 0, interested: 0, won: 0, lost: 0 };
  statusRows.forEach((r) => {
    if (r.status in counts) counts[r.status as LeadStatus] = Number(r.count) || 0;
  });
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const wonBreakdown = breakdownOf(totals);
  const insights = managerView ? await getManagerInsights(scope, filters, today, total, wonBreakdown) : null;
  // Manager team view: who has open leads with no follow-up date, or Won leads
  // with no sales order yet (same rules as followUps.none / wonBreakdown.none).
  const attention: any[] = managerView
    ? ((await sequelize.query(
        `SELECT l."ownerId", u."firstName", u."lastName",
                COUNT(*) FILTER (WHERE l."status" IN ('new', 'contacted', 'interested') AND l."nextFollowUpDate" IS NULL)::int AS "noFollowUp",
                COUNT(*) FILTER (WHERE l."status" = 'won' AND q."id" IS NULL)::int AS "wonNoOrder"
           FROM "leads" l JOIN "users" u ON u."id" = l."ownerId" LEFT JOIN "quotations" q ON q."id" = l."salesOrderId"
          WHERE ${where}
          GROUP BY l."ownerId", u."firstName", u."lastName"
         HAVING COUNT(*) FILTER (WHERE l."status" IN ('new', 'contacted', 'interested') AND l."nextFollowUpDate" IS NULL) > 0
             OR COUNT(*) FILTER (WHERE l."status" = 'won' AND q."id" IS NULL) > 0
          ORDER BY 4 DESC, 5 DESC, l."ownerId" ASC
          LIMIT 50`,
        { replacements, type: QueryTypes.SELECT }
      )) as any[])
    : [];
  // Employee web view (?conversion=confirmed, not the manager team view): Lost
  // reasons from the latest Lost status change of each Lost lead in range.
  const lostReasons =
    confirmedRule && !managerView && counts.lost > 0
      ? lostReasonBreakdown(
          ((await sequelize.query(
            `SELECT DISTINCT ON (h."leadId") h."meta"->>'note' AS "note"
               FROM "lead_history" h JOIN "leads" l ON l."id" = h."leadId"
              WHERE ${where} AND l."status" = 'lost' AND h."event" = 'STATUS_CHANGE' AND h."newValue" = 'lost'
              ORDER BY h."leadId", h."changedAt" DESC`,
            { replacements, type: QueryTypes.SELECT }
          )) as any[]).map((r) => r.note)
        )
      : null;
  return {
    filters: { from: filters.from, to: filters.to, owner: filters.ownerId, source: filters.source },
    today,
    total,
    counts,
    conversionRate: confirmedRule ? confirmedConversion(wonBreakdown.active, total) : conversionRate(counts.won, total),
    orderValue: Math.round((Number(confirmedRule ? totals?.orderValueLive : totals?.orderValue) || 0) * 100) / 100,
    followUps: { dueToday: Number(totals?.dueToday) || 0, overdue: Number(totals?.overdue) || 0, none: Number(totals?.noFollowUp) || 0 },
    ...(confirmedRule ? { conversionRule: "won_with_live_order", wonBreakdown, orderValueDraft: draftOrderValue(totals?.orderValue, totals?.orderValueLive) } : {}),
    ...(managerView ? { insights } : {}),
    ...(managerView
      ? {
          attention: attention.map((r) => ({
            owner: { id: Number(r.ownerId), name: [r.firstName, r.lastName].filter(Boolean).join(" ").trim() || `User ${r.ownerId}` },
            noFollowUp: Number(r.noFollowUp) || 0,
            wonNoOrder: Number(r.wonNoOrder) || 0,
          })),
        }
      : {}),
    ...(lostReasons ? { lostReasons } : {}),
    employeePerformance: perfRows.map((r) => ({
      ownerId: Number(r.ownerId),
      name: fullName(r),
      role: r.role,
      total: Number(r.total),
      won: Number(r.won),
      lost: Number(r.lost),
      open: Number(r.open),
      conversionRate: managerView ? confirmedConversion(Number(r.wonActive), Number(r.total)) : conversionRate(Number(r.won), Number(r.total)),
      orderValue: Math.round((Number(managerView ? r.orderValueLive : r.orderValue) || 0) * 100) / 100,
      ...(managerView ? { wonBreakdown: breakdownOf(r) } : {}),
    })),
    ...(perfPaged ? { employeePerformancePagination: pageOf(perfPage, PERF_PAGE_SIZE, showPerf ? Number(perfCount[0]?.total) || 0 : 0) } : {}),
  };
};

// ── Dashboard export (Excel) ─────────────────────────────────────────────

/**
 * The dashboard as Excel: the cards, by source and per owner, for the same
 * scope and filters as GET /leads/dashboard (admin / manager, like the lead export).
 */
export const exportDashboard = async (caller: Caller, query: any): Promise<{ buffer: Buffer; fileName: string }> => {
  if (!isAdmin(caller) && !isManager(caller)) throw new ServiceError("Only an admin or manager can export the dashboard", 403);
  const d: any = await getDashboard(caller, { ...query, perfPage: undefined });
  const inr = "#,##0.00";
  const wb = new ExcelJS.Workbook();
  wb.creator = "SalesVera";

  const s = wb.addWorksheet("Summary");
  s.columns = [{ header: "Figure", key: "k", width: 36 }, { header: "Value", key: "v", width: 20 }];
  s.getRow(1).font = { bold: true };
  const f = d.filters;
  const owner = f.owner ? d.employeePerformance.find((r: any) => r.ownerId === f.owner)?.name ?? `#${f.owner}` : "Whole team";
  const rows: [string, any, string?][] = [
    ["From", f.from ?? "All time"],
    ["To", f.to ?? "Today"],
    ["Owner", owner],
    ["Source", f.source ? SOURCE_LABELS[f.source as keyof typeof SOURCE_LABELS] ?? f.source : "All sources"],
    ["Total leads", d.total],
    ["New", d.counts.new],
    ["Contacted", d.counts.contacted],
    ["Interested", d.counts.interested],
    ["Won", d.counts.won],
    ["Lost", d.counts.lost],
  ];
  if (d.wonBreakdown) {
    rows.push(
      ["Won – live sales order", d.wonBreakdown.active],
      ["Won – draft order (not counted)", d.wonBreakdown.draft],
      ["Won – order cancelled", d.wonBreakdown.cancelled],
      ["Won – no sales order", d.wonBreakdown.none],
    );
  }
  rows.push(
    [d.wonBreakdown ? "Conversion % (won with live order ÷ total)" : "Conversion % (won ÷ total)", d.conversionRate],
    [d.wonBreakdown ? "Order value from leads (₹, live orders, no drafts)" : "Order value from leads (₹)", d.orderValue, inr],
    ["Follow-ups due today", d.followUps.dueToday],
    ["Overdue follow-ups", d.followUps.overdue],
  );
  if (d.insights) {
    rows.push([`Stuck leads (no activity ${d.insights.stuckDays}+ days)`, d.insights.stuck], ["Average days to win", d.insights.avgDaysToWin ?? "—"]);
    if (d.insights.previous) {
      const p = d.insights.previous;
      rows.push([`Previous period (${p.from} to ${p.to}) – total leads`, p.total], ["Previous period – conversion %", p.conversionRate], ["Previous period – order value (₹)", p.orderValue, inr]);
    }
  }
  rows.forEach(([k, v, fmt]) => {
    const row = s.addRow({ k, v });
    if (fmt) row.getCell(2).numFmt = fmt;
  });

  if (d.insights?.bySource?.length) {
    const ws = wb.addWorksheet("By source");
    ws.columns = [
      { header: "Source", key: "label", width: 18 }, { header: "Leads", key: "total", width: 10 }, { header: "Won", key: "won", width: 10 },
      { header: "Won – live order", key: "wonActive", width: 16 }, { header: "Conversion %", key: "conversionRate", width: 14 },
    ];
    ws.getRow(1).font = { bold: true };
    d.insights.bySource.forEach((r: any) => ws.addRow(r));
  }

  if (d.employeePerformance.length) {
    const ws = wb.addWorksheet("By owner");
    ws.columns = [
      { header: "Owner", key: "name", width: 26 }, { header: "Role", key: "role", width: 12 }, { header: "Leads", key: "total", width: 10 },
      { header: "Open", key: "open", width: 10 }, { header: "Won", key: "won", width: 10 },
      ...(d.wonBreakdown ? [{ header: "Live orders", key: "live", width: 12 }] : []),
      { header: "Lost", key: "lost", width: 10 },
      { header: "Conversion %", key: "conversionRate", width: 14 }, { header: "Order value (₹)", key: "orderValue", width: 16 },
    ];
    ws.getRow(1).font = { bold: true };
    d.employeePerformance.forEach((r: any) => ws.addRow({ ...r, live: r.wonBreakdown?.active }));
    ws.getColumn("orderValue").numFmt = inr;
  }

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, fileName: `lead-dashboard-${todayIST()}.xlsx` };
};

// ── Excel export ─────────────────────────────────────────────────────────

const EXPORT_LIMIT = 10000;

export const exportLeads = async (caller: Caller, query: any): Promise<{ buffer: Buffer; fileName: string; count: number }> => {
  if (!isAdmin(caller) && !isManager(caller)) throw new ServiceError("Only an admin or manager can export leads", 403);
  const scope = await scopeOf(caller);
  const filters = parseListFilters({ ...query, page: 1, limit: 1 });
  const { where, replacements } = buildWhere(scope, filters, todayIST());
  const rows: any[] = await sequelize.query(
    `SELECT ${LIST_SELECT},
            (SELECT STRING_AGG(lp."productName" || ' × ' || TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM lp."quantity"::text)), ', ' ORDER BY lp."id")
               FROM "lead_products" lp WHERE lp."leadId" = l."id") AS "productsText"
       ${FROM_JOINS} WHERE ${where} ORDER BY l."createdAt" DESC, l."id" DESC LIMIT ${EXPORT_LIMIT}`,
    { replacements, type: QueryTypes.SELECT }
  );

  const wb = new ExcelJS.Workbook();
  wb.creator = "SalesVera";
  const ws = wb.addWorksheet("Leads");
  ws.columns = [
    { header: "Lead ID", key: "id", width: 9 },
    { header: "Customer", key: "customer", width: 28 },
    { header: "Contact Person", key: "contact", width: 22 },
    { header: "Phone", key: "phone", width: 15 },
    { header: "Email", key: "email", width: 26 },
    { header: "Status", key: "status", width: 12 },
    { header: "Owner", key: "owner", width: 22 },
    { header: "Lead Source", key: "source", width: 12 },
    { header: "Products Interested", key: "products", width: 40 },
    { header: "Next Follow-up", key: "followUp", width: 14 },
    { header: "Created On", key: "createdAt", width: 18 },
    { header: "Sales Order No.", key: "orderNo", width: 16 },
    { header: "Order Value", key: "orderValue", width: 14 },
    { header: "Notes", key: "notes", width: 40 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  const ist = (d: any) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ") : "");
  for (const r of rows) {
    const m = mapListRow(r);
    ws.addRow({
      id: m.id,
      customer: m.customerName,
      contact: m.contactPerson,
      phone: m.phone ?? "",
      email: m.customerEmail ?? "",
      status: m.statusLabel,
      owner: m.owner.name,
      source: m.sourceLabel ?? "",
      products: r.productsText ?? "",
      followUp: m.nextFollowUpDate ?? "",
      createdAt: ist(m.createdAt),
      orderNo: m.salesOrder?.number ?? "",
      orderValue: m.salesOrder ? m.salesOrder.totalValue : "",
      notes: m.notes ?? "",
    });
  }
  ws.getColumn("orderValue").numFmt = "#,##0.00";
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, fileName: `leads-${todayIST()}.xlsx`, count: rows.length };
};

// ── Sales order from a lead ──────────────────────────────────────────────

/**
 * The full sale order created from a lead, for anyone who can see the lead
 * (employee: own leads; manager: team; admin: company), whatever its status —
 * a cancelled order still opens. Lists hide cancelled orders, so the lead page
 * opens its order from here instead of sending people to a list.
 */
export const getLeadSalesOrder = async (caller: Caller, leadId: number) => {
  const lead = await findVisibleLead(caller, leadId);
  if (!lead.salesOrderId) throw new ServiceError("This lead has no sales order yet", 404, { code: "NO_SALES_ORDER" });
  const order: any = await Quotations.findOne({ where: { id: lead.salesOrderId, companyId: lead.companyId } });
  if (!order) throw new ServiceError("Sales order not found", 404);
  const plain = order.toJSON();
  // Some rows store the document one level deeper (quotation.quotation), as in My Sales.
  return { ...plain, quotation: plain.quotation?.quotation || plain.quotation || {}, leadId: lead.id };
};

/** What the sale order form should start with: the client and the lead's items at today's prices. */
export const getSalesOrderPrefill = async (caller: Caller, leadId: number) => {
  const details = await getLeadDetails(caller, leadId);
  if (details.salesOrder && !mayReorder(details.status, details.salesOrder.id, details.salesOrder.status)) {
    throw new ServiceError("A sales order was already created from this lead", 409, { code: "LEAD_ALREADY_WON", salesOrderId: details.salesOrder.id });
  }
  const c: any = details.customer ?? {};
  return {
    leadId: details.id,
    customerId: details.customerId,
    customerName: c.name ?? "",
    customerAddress: c.address ?? "",
    billTo: {
      name: c.name ?? "", email: c.email ?? "", mobile: c.mobile ?? "", address: c.address ?? "", city: c.city ?? "",
      state: c.state ?? "", country: c.country || "India", pincode: c.pincode ?? "", gstNumber: c.gstNumber ?? "", panNumber: c.panNumber ?? "",
    },
    items: details.products
      .filter((p: any) => p.inInventory)
      .map((p: any) => ({
        itemName: p.name,
        category: p.categoryName,
        categoryId: p.categoryId,
        subCategoryId: p.productId,
        quantity: p.quantity,
        rate: p.price ?? 0,
        gst: p.gst ?? 18,
        discount: 0,
        trackStock: p.trackStock,
        stockQuantity: p.stockQuantity,
        allowOutOfStock: p.allowOutOfStock,
      })),
    removedProducts: details.products.filter((p: any) => !p.inInventory).map((p: any) => p.name),
  };
};

export const createSalesOrderFromLead = async (caller: Caller, leadId: number, body: any) => {
  const data = body && typeof body === "object" ? { ...body } : {};
  // Same checks as the existing sale order endpoints (POST /admin|/api/addquotation).
  if (!data.items || !Array.isArray(data.items) || data.items.length === 0) throw new ServiceError("Items are required");
  for (const item of data.items) {
    if (!item?.itemName || !item?.quantity || !item?.rate) throw new ServiceError("Invalid item data");
    if (!(Number(item.quantity) > 0)) throw new ServiceError("Quantity must be greater than zero");
  }
  await findVisibleLead(caller, leadId); // 404 first

  const actor = { userId: caller.userId, role: caller.role };
  const result = await sequelize.transaction(async (transaction) => {
    // Row lock: a double tap or two people at once — the second waits, then
    // sees the lead already has its order and is refused; no second order is created.
    const lead = await findVisibleLead(caller, leadId, transaction, true);
    // A Won lead whose order was cancelled / rejected / deleted may get a new one;
    // the old order stays (and keeps its link to this lead in its own document).
    const previous: any = lead.salesOrderId
      ? await Quotations.findOne({ where: { id: lead.salesOrderId, companyId: lead.companyId }, attributes: ["id", "quotationNumber", "status"], transaction })
      : null;
    if (lead.salesOrderId && !(previous && mayReorder(lead.status, lead.salesOrderId, previous.status))) {
      throw new ServiceError("A sales order was already created from this lead", 409, { code: "LEAD_ALREADY_WON", salesOrderId: lead.salesOrderId });
    }
    const customer = await loadCustomerInCompany(caller, lead.companyId, lead.customerId, transaction);
    const customerName = String(data.customerName || customer.name || "").trim();
    if (!customerName) throw new ServiceError("Customer name is required");

    const quotationNumber = await generateQuotationNumber();
    // Employees create drafts, exactly like POST /api/addquotation; admins and
    // managers may send a status, like POST /admin/addquotation.
    const status = isEmployee(caller) ? "draft" : data.status || "draft";
    const document = { ...data, customerName, companyId: lead.companyId, leadId: lead.id };
    // The order belongs to the lead's owner so it counts toward their sales.
    const order: any = await Quotations.create(
      {
        userId: lead.ownerId,
        quotationNumber,
        companyId: lead.companyId,
        customerName,
        referenceNumber: data.referenceNumber,
        quotation: document,
        status,
        isConsumed: false,
        guid: null,
        alterid: null,
        gstNumber: data.gstNumber || data.billToGstNumber || null,
      } as any,
      { transaction }
    );
    // Stock follows the existing sale order rules (modules/inventory).
    await InventoryService.applySaleOrderStock(order, null, order.status, actor, transaction);

    const prev = lead.status;
    await lead.update({ status: "won", salesOrderId: order.id, wonAt: lead.wonAt ?? new Date() }, { transaction });
    if (previous) {
      // New order in place of a dead one: the history keeps both numbers.
      await addHistory(lead, "UPDATED", caller.userId, null, "salesOrder",
        {
          salesOrderId: order.id, quotationNumber,
          previousSalesOrderId: previous.id, previousQuotationNumber: previous.quotationNumber, previousStatus: previous.status,
          changes: { salesOrder: { from: `${previous.quotationNumber} (${previous.status})`, to: quotationNumber } },
        }, transaction);
    } else if (prev === "won") {
      // Already marked Won by hand: only the order is new.
      await addHistory(lead, "UPDATED", caller.userId, null, "salesOrder",
        { salesOrderId: order.id, quotationNumber, changes: { salesOrder: { from: null, to: quotationNumber } } }, transaction);
    } else {
      await addHistory(lead, "STATUS_CHANGE", caller.userId, prev, "won", { salesOrderId: order.id, quotationNumber }, transaction);
    }
    return order;
  });

  return { salesOrder: result.toJSON(), lead: await getLeadDetails(caller, leadId) };
};

// ── Module access management (admin) ─────────────────────────────────────

const assertAdmin = (caller: Caller) => {
  if (!isAdmin(caller)) throw new ServiceError("Only an admin can manage module access", 403);
};

/** Employees of the admin's company with their Leads switch. */
export const listModuleEmployees = async (caller: Caller, query: any) => {
  assertAdmin(caller);
  const companyId = companyOf(caller);
  const people = await companyPeopleIds(caller, companyId);
  const page = Math.max(1, Math.floor(Number(query?.page)) || 1);
  const limit = Math.min(200, Math.max(1, Math.floor(Number(query?.limit)) || 50));
  const search = String(query?.search ?? "").trim().slice(0, 100);
  const leads = String(query?.leads ?? "").toLowerCase();
  const departmentId = query?.departmentId ? Number(query.departmentId) : null;
  const clauses = [`u."id" IN (:people)`, `u."role" = 'employee'`, `u."status" <> 'delete'`];
  const replacements: Record<string, any> = { people: people.length ? people : [0] };
  if (search) {
    clauses.push(`(u."firstName" ILIKE :like OR u."lastName" ILIKE :like OR u."email" ILIKE :like OR u."employeeCode" ILIKE :like
                   OR (COALESCE(u."firstName", '') || ' ' || COALESCE(u."lastName", '')) ILIKE :like)`);
    replacements.like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  }
  if (leads === "enabled") clauses.push(`u."leadsEnabled" = true`);
  if (leads === "disabled") clauses.push(`u."leadsEnabled" = false`);
  if (departmentId) {
    clauses.push(`u."departmentId" = :departmentId`);
    replacements.departmentId = departmentId;
  }
  const where = clauses.join(" AND ");
  const [rows, [countRow], [summary]]: [any[], any[], any[]] = await Promise.all([
    sequelize.query(
      `SELECT u."id", u."firstName", u."lastName", u."email", u."employeeCode", u."status", u."leadsEnabled", u."departmentId",
              d."deptName" AS "department",
              m."id" AS "managerId", m."firstName" AS "managerFirstName", m."lastName" AS "managerLastName", m."email" AS "managerEmail", m."role" AS "managerRole",
              (SELECT COUNT(*) FROM "leads" l WHERE l."ownerId" = u."id")::int AS "leadCount"
         FROM "users" u
         LEFT JOIN "departments" d ON d."id" = u."departmentId"
         LEFT JOIN LATERAL (
           SELECT c."id", c."firstName", c."lastName", c."email", c."role"
             FROM "UserCreators" uc JOIN "users" c ON c."id" = uc."created_by_user_id"
            WHERE uc."user_id" = u."id" LIMIT 1
         ) m ON true
        WHERE ${where}
        ORDER BY u."firstName" ASC NULLS LAST, u."id" ASC
        LIMIT :limit OFFSET :offset`,
      { replacements: { ...replacements, limit, offset: (page - 1) * limit }, type: QueryTypes.SELECT }
    ),
    sequelize.query(`SELECT COUNT(*)::int AS "total" FROM "users" u WHERE ${where}`, { replacements, type: QueryTypes.SELECT }),
    sequelize.query(
      `SELECT COUNT(*)::int AS "all", COUNT(*) FILTER (WHERE u."leadsEnabled" = true)::int AS "enabled"
         FROM "users" u WHERE u."id" IN (:people) AND u."role" = 'employee' AND u."status" <> 'delete'`,
      { replacements: { people: replacements.people }, type: QueryTypes.SELECT }
    ),
  ]);
  const total = Number(countRow?.total) || 0;
  return {
    items: rows.map((r) => ({
      id: Number(r.id),
      name: fullName(r),
      email: r.email,
      employeeCode: r.employeeCode,
      status: r.status,
      department: r.department ?? null,
      departmentId: r.departmentId ?? null,
      manager: r.managerId ? { id: Number(r.managerId), name: fullName({ firstName: r.managerFirstName, lastName: r.managerLastName, email: r.managerEmail }), role: r.managerRole } : null,
      leadsEnabled: r.leadsEnabled === true,
      leadCount: Number(r.leadCount) || 0,
    })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    summary: { employees: Number(summary?.all) || 0, enabled: Number(summary?.enabled) || 0 },
  };
};

/** One employee's module switches (for the Employee Profile → Modules tab). */
export const getEmployeeModules = async (caller: Caller, userIdRaw: unknown) => {
  assertAdmin(caller);
  const companyId = companyOf(caller);
  const userId = parsePositiveId(userIdRaw, "userId");
  const people = new Set(await companyPeopleIds(caller, companyId));
  const [row]: any[] = await sequelize.query(
    `SELECT "id", "role", "status", "leadsEnabled", (SELECT COUNT(*) FROM "leads" l WHERE l."ownerId" = :id)::int AS "leadCount"
       FROM "users" WHERE "id" = :id`,
    { replacements: { id: userId }, type: QueryTypes.SELECT }
  );
  if (!row || !people.has(userId) || row.status === "delete") throw new ServiceError("Employee not found in your company", 404);
  return {
    userId,
    role: row.role,
    // Only employees are switched per person; managers always have Leads.
    configurable: row.role === "employee",
    modules: { leads: row.role === "employee" ? row.leadsEnabled === true : row.role === "manager" },
    leadCount: Number(row.leadCount) || 0,
  };
};

/** Turns Leads on/off for some employees of the admin's company. Leads themselves are never touched. */
export const setLeadsAccess = async (caller: Caller, userIds: unknown, enabled: unknown) => {
  assertAdmin(caller);
  const companyId = companyOf(caller);
  if (typeof enabled !== "boolean") throw new ServiceError("enabled must be true or false", 400, { field: "enabled" });
  if (!Array.isArray(userIds) || userIds.length === 0) throw new ServiceError("Choose at least one employee", 400, { field: "userIds" });
  if (userIds.length > 500) throw new ServiceError("At most 500 employees at a time", 400, { field: "userIds" });
  const ids = Array.from(new Set(userIds.map((v) => parsePositiveId(v, "userId"))));

  const people = new Set(await companyPeopleIds(caller, companyId));
  const rows: any[] = await sequelize.query(`SELECT "id", "role", "status", "leadsEnabled" FROM "users" WHERE "id" IN (:ids)`, {
    replacements: { ids }, type: QueryTypes.SELECT,
  });
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const refused = ids.filter((id) => {
    const r = byId.get(id);
    return !r || !people.has(id) || r.role !== "employee" || r.status === "delete";
  });
  if (refused.length) {
    throw new ServiceError("Leads can be switched only for employees of your company", 403, { code: "NOT_COMPANY_EMPLOYEE", userIds: refused });
  }
  const toChange = ids.filter((id) => byId.get(id)?.leadsEnabled !== enabled);
  if (toChange.length) {
    await sequelize.query(`UPDATE "users" SET "leadsEnabled" = :enabled WHERE "id" IN (:ids)`, { replacements: { enabled, ids: toChange } });
    // Live apps refresh their menu right away; others on their next profile load.
    toChange.forEach((id) => emitToUser(id, "modules_updated", { modules: { leads: enabled }, at: new Date().toISOString() }));
  }
  return { enabled, updated: toChange.length, unchanged: ids.length - toChange.length, userIds: ids };
};
