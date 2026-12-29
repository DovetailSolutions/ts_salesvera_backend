import { QueryTypes } from "sequelize";
import { sequelize, Category, SubCategory } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { Actor, resolveInventoryOwnerId } from "./inventory.service";

// ============================================================
// Who may change the inventory catalogue (categories and their items) and
// whether a category / item can be deleted.
//
// Writes: the company admin ("admin") or the account owner ("user") only —
// the same two roles the bulk upload allows. Managers and employees can
// still read the catalogue; every write from them is refused with 403.
//
// Scope: a caller works on one inventory, the one resolveInventoryOwnerId
// gives (the same rule GET /admin/getcategory uses to decide which
// categories they see). A category belongs to it when category.adminId is
// that owner; an item when the item or its category is owned by it (the
// rule stock deduction already uses). Anything else answers 404, so another
// company's ids look exactly like ids that don't exist.
// ============================================================

const EDITOR_ROLES = ["admin", "user"];

export const requireCatalogEditor = async (actor: Actor): Promise<number> => {
  if (!EDITOR_ROLES.includes(String(actor.role))) {
    throw new ServiceError("Only the company admin or account owner can change the inventory", 403);
  }
  return resolveInventoryOwnerId(Number(actor.userId), actor.role);
};

const validId = (raw: unknown, what: string) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError(`${what} not found`, 404);
  return id;
};

export const assertOwnCategory = async (actor: Actor, rawId: unknown) => {
  const ownerId = await requireCatalogEditor(actor);
  const id = validId(rawId, "Category");
  const category: any = await Category.findByPk(id);
  if (!category || Number(category.adminId) !== ownerId) throw new ServiceError("Category not found", 404);
  return { category, ownerId };
};

export const assertOwnItem = async (actor: Actor, rawId: unknown) => {
  const ownerId = await requireCatalogEditor(actor);
  const id = validId(rawId, "Item");
  const item: any = await SubCategory.findByPk(id);
  if (!item) throw new ServiceError("Item not found", 404);
  if (Number(item.adminId) !== ownerId) {
    const category: any = await Category.findByPk(Number(item.CategoryId), { attributes: ["id", "adminId"] });
    if (!category || Number(category.adminId) !== ownerId) throw new ServiceError("Item not found", 404);
  }
  return { item, ownerId };
};

// Where an item is used. Quotations / sales orders and proforma invoices
// keep their lines in JSON (items[].subCategoryId); leads, sales targets,
// meetings and incentive rules point at it by id; stock movements record
// its stock history. Any use blocks deleting it.
export interface ItemUsage {
  quotations: number;
  proformaInvoices: number;
  leads: number;
  salesTargets: number;
  meetings: number;
  incentiveRules: number;
  stockMovements: number;
}

const JSON_LINES = (col: string) => `
  exists (
    select 1 from json_array_elements(
      case when json_typeof(${col} -> 'items') = 'array' then ${col} -> 'items' else '[]'::json end
    ) e where (e ->> 'subCategoryId') = :sid
  )`;

export const itemUsage = async (subCategoryId: number): Promise<ItemUsage> => {
  const replacements = { id: subCategoryId, sid: String(subCategoryId) };
  const [row]: any[] = await sequelize.query(
    `select
       (select count(*) from quotations q where ${JSON_LINES("q.quotation")})::int as quotations,
       (select count(*) from invoices i where ${JSON_LINES("i.invoice")})::int as "proformaInvoices",
       (select count(*) from lead_products where "productId" = :id)::int as leads,
       (select count(*) from sales_target_products where "productId" = :id)::int as "salesTargets",
       (select count(*) from meetings where subcategory_id = :id)::int as meetings,
       (select count(*) from sales_incentive_rules where "productIds" @> to_jsonb(array[:id]::int[])
          or "productIds" @> to_jsonb(array[:sid]::text[]))::int as "incentiveRules",
       (select count(*) from inventory_stock_movements where "subCategoryId" = :id and type <> 'adjustment')::int as "stockMovements"`,
    { replacements, type: QueryTypes.SELECT }
  );
  return row as ItemUsage;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const describeUsage = (u: ItemUsage) =>
  [
    u.quotations && plural(u.quotations, "quotation or sales order", "quotations or sales orders"),
    u.proformaInvoices && plural(u.proformaInvoices, "proforma invoice"),
    u.leads && plural(u.leads, "lead"),
    u.salesTargets && plural(u.salesTargets, "sales target"),
    u.meetings && plural(u.meetings, "meeting"),
    u.incentiveRules && plural(u.incentiveRules, "incentive rule"),
    u.stockMovements && plural(u.stockMovements, "stock movement"),
  ].filter(Boolean) as string[];

// A category is only deleted when it is empty: the database cascades a
// category delete to its items, so deleting a non-empty one would silently
// remove items that orders, leads or targets still point at.
export const deleteCategory = async (actor: Actor, rawId: unknown) => {
  const { category } = await assertOwnCategory(actor, rawId);
  const items = await SubCategory.count({ where: { CategoryId: category.id } });
  if (items > 0) {
    throw new ServiceError(
      `"${category.category_name}" still has ${plural(items, "item")}. Move or delete ${items === 1 ? "it" : "them"} first.`,
      409,
      { code: "CATEGORY_NOT_EMPTY", items }
    );
  }
  await category.destroy();
  return { id: Number(category.id), name: category.category_name };
};

// An item is deleted only when nothing uses it, and never when it comes
// from Tally (the next Tally sync would bring it straight back).
export const deleteItem = async (actor: Actor, rawId: unknown) => {
  const { item } = await assertOwnItem(actor, rawId);
  if (item.tally_guid || item.stockFromTally) {
    throw new ServiceError(`"${item.sub_category_name}" comes from Tally — remove it in Tally instead.`, 409, {
      code: "ITEM_FROM_TALLY",
    });
  }
  const usage = await itemUsage(Number(item.id));
  const used = describeUsage(usage);
  if (used.length) {
    throw new ServiceError(`"${item.sub_category_name}" is used on ${used.join(", ")}, so it can't be deleted.`, 409, {
      code: "ITEM_IN_USE",
      usage,
    });
  }
  const images = Array.isArray(item.images) ? item.images : [];
  await item.destroy();
  // images: the caller removes the photo files (inventory.images.service).
  return { id: Number(item.id), name: item.sub_category_name, categoryId: Number(item.CategoryId), images };
};
