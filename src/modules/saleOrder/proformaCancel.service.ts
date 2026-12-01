import { Op } from "sequelize";
import { sequelize, Quotations, Invoices } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import * as InventoryService from "../inventory/inventory.service";
import { StockMovement } from "../inventory/inventory.models";
import { Actor, assertCancelAllowedForCompany, orderCompanyOf } from "./saleOrderCancel.service";

// ============================================================
// Cancel a proforma invoice — same rules as cancelling a sale order:
//   • not when the company is connected to Tally, nor when the proforma
//     itself is in Tally (has a GUID) — cancel it in Tally instead;
//   • not a FINAL tax invoice (isFinalized) — an issued invoice is a legal
//     document;
//   • not when already cancelled / rejected / deleted.
//
// In ONE transaction:
//   • the proforma → status "cancelled" (record kept; reason + time saved in
//     its `invoice` JSON);
//   • stock it took (items set to deduct on proforma) is put back;
//   • the quantities it consumed from its sale order are released, so the
//     order can be invoiced again (isConsumed recalculated) — unless that
//     sale order is itself closed.
// ============================================================

const CLOSED = ["cancelled", "rejected", "deleted"];

const hasGuid = (v: any) => v != null && String(v).trim() !== "" && String(v).trim().toLowerCase() !== "null";

export const cancelProformaInvoice = async (
  id: number,
  actor: Actor,
  callerCompanyId: number | null,
  reason?: string
) => {
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError("Proforma invoice id is required");

  return sequelize.transaction(async (transaction) => {
    const inv: any = await (Invoices as any).findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!inv) throw new ServiceError("Proforma invoice not found", 404);

    await InventoryService.assertCanChangeSaleOrder(actor, Number(inv.userId));
    const invCompanyId = orderCompanyOf(inv);
    if (
      actor.role !== "super_admin" &&
      callerCompanyId &&
      invCompanyId != null &&
      invCompanyId !== Number(callerCompanyId)
    ) {
      throw new ServiceError("You do not have access to this proforma invoice", 403);
    }

    await assertCancelAllowedForCompany(invCompanyId ?? callerCompanyId);

    if (hasGuid(inv.guid)) {
      throw new ServiceError(
        "This proforma invoice is in Tally, so it can't be cancelled here. Cancel it in Tally — the change will sync.",
        403,
        { code: "TALLY_PROFORMA" }
      );
    }

    if (inv.isFinalized) {
      throw new ServiceError(
        `Invoice ${inv.invoiceNumber || `#${inv.id}`} is a final tax invoice, so it can't be cancelled.`,
        400,
        { code: "INVOICE_FINALIZED" }
      );
    }

    const status = String(inv.status || "draft");
    if (CLOSED.includes(status)) {
      throw new ServiceError(`This proforma invoice is already ${status}`, 400, { code: "ALREADY_CLOSED", status });
    }

    const ledgerBefore = Number((await (StockMovement as any).max("id", { transaction })) || 0);

    // 1) Proforma → cancelled, its stock back.
    inv.status = "cancelled";
    await InventoryService.applyProformaStock(inv, status, "cancelled", actor, transaction);
    if (inv.invoice && typeof inv.invoice === "object") {
      const cancelReason = reason ? String(reason).trim().slice(0, 500) : "";
      inv.invoice = {
        ...inv.invoice,
        ...(cancelReason ? { cancelReason } : {}),
        cancelledAt: new Date().toISOString(),
      };
      inv.changed("invoice", true);
    }
    await inv.save({ transaction });

    // 2) Release the quantities it consumed from its sale order.
    let saleOrderReleased: { id: number; quotationNumber: string | null } | null = null;
    if (inv.quotationId) {
      const order: any = await (Quotations as any).findByPk(Number(inv.quotationId), {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const q = order?.quotation;
      if (order && !CLOSED.includes(String(order.status)) && Array.isArray(q?.items)) {
        const invItems: any[] = Array.isArray(inv.invoice?.items) ? inv.invoice.items : [];
        const byIndex = new Map<string, number>();
        for (const it of invItems) {
          const key = String(it?.index);
          byIndex.set(key, (byIndex.get(key) || 0) + (Number(it?.quantity) || 0));
        }
        let changed = false;
        const items = q.items.map((qItem: any) => {
          const back = byIndex.get(String(qItem.index)) || 0;
          if (back <= 0) return qItem;
          changed = true;
          const base = Number(qItem.quantity) || 0;
          const consumed = Math.max(0, (Number(qItem.consumedQuantity) || 0) - back);
          return { ...qItem, consumedQuantity: consumed, remainingQuantity: base - consumed };
        });
        if (changed) {
          order.set("quotation", { ...q, items });
          order.changed("quotation", true);
          order.set(
            "isConsumed",
            items.length > 0 && items.every((it: any) => Number(it.remainingQuantity ?? (Number(it.quantity) || 0)) <= 0)
          );
          await order.save({ transaction });
          saleOrderReleased = { id: Number(order.id), quotationNumber: order.quotationNumber ?? null };
        }
      }
    }

    const restored: any[] = await (StockMovement as any).findAll({
      where: { invoiceId: id, type: "proforma_reversal", id: { [Op.gt]: ledgerBefore } },
      attributes: ["subCategoryId", "quantity", "balanceAfter"],
      transaction,
    });

    return {
      id,
      invoiceNumber: inv.invoiceNumber ?? null,
      previousStatus: status,
      status: "cancelled",
      saleOrderReleased,
      stockRestored: restored.map((r) => ({
        subCategoryId: Number(r.subCategoryId),
        quantity: Number(r.quantity),
        balanceAfter: Number(r.balanceAfter),
      })),
    };
  });
};
