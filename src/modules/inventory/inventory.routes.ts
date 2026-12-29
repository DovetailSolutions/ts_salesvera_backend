import { Router } from "express";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import { handleInventoryFileUpload, handleItemImageUpload } from "./inventory.upload";
import * as InventoryController from "./inventory.controller";

// ============================================================
// Inventory routes — mounted at "/admin" in server.ts.
// Bulk item upload: validate (dry run, saves nothing) then import
// (all-or-nothing). Admin and company owner only — the service checks again.
// ============================================================
const router = Router();
const inventoryManagers = [tokenCheck, authorizeRoles("admin", "user")];

router.post("/inventory/items/bulk/validate", ...inventoryManagers, handleInventoryFileUpload, InventoryController.validateBulkItems);
router.post("/inventory/items/bulk/import", ...inventoryManagers, handleInventoryFileUpload, InventoryController.importBulkItems);
// Download every item (optional ?categoryId=) as .xlsx or .csv (?format=).
router.get("/inventory/items/export", ...inventoryManagers, InventoryController.exportItems);
// Item photos (multipart "images", up to 8 per item, JPEG / PNG / WebP ≤ 5 MB).
router.post("/inventory/items/:id/images", ...inventoryManagers, InventoryController.checkItemImageAccess, handleItemImageUpload, InventoryController.uploadItemImages);
router.delete("/inventory/items/:id/images/:imageId", ...inventoryManagers, InventoryController.deleteItemImage);

export default router;
