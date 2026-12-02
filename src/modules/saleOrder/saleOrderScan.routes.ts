import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission, checkInvoiceCreatePermission } from "../../config/checkPermission";
import { badRequest, createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { scanSaleOrderImage } from "./saleOrderScan.service";
import { requireTrustedDevice } from "../attendanceSecurity/deviceGate";

// Mobile (/api) only — blocked from a new device until an admin approves it.
const salesDevice = requireTrustedDevice("access sale orders and invoices");

// ============================================================
// POST /api/sale-orders/scan   multipart field "image"
// POST /api/invoices/scan      multipart field "image"
// Reads a photo of an order and returns fields to pre-fill the mobile
// "New Sales Order" / "New Performa Invoice" form. Each route needs the same
// permission as creating that document.
// ============================================================

const MAX_MB = 10;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
}).single("image");

const handleUpload = (req: Request, res: Response, next: NextFunction): void => {
  upload(req, res, (err: any) => {
    if (err?.code === "LIMIT_FILE_SIZE") return badRequest(res, `The photo is too large — the maximum is ${MAX_MB} MB.`);
    if (err) return badRequest(res, "Upload a single photo in the \"image\" field.");
    next();
  });
};

const router = Router();

const scanHandler = async (req: Request, res: Response) => {
  try {
    if (!req.file) return badRequest(res, "Please attach a photo of the order.");
    const data = await scanSaleOrderImage(req.file.buffer, req.file.mimetype);
    createSuccess(res, "Order details extracted", data);
  } catch (error) {
    handleServiceError(res, error);
  }
};

router.post("/sale-orders/scan", tokenCheck, salesDevice, checkPermission("quotation", "create"), handleUpload, scanHandler);
router.post("/invoices/scan", tokenCheck, salesDevice, checkInvoiceCreatePermission(), handleUpload, scanHandler);

export default router;
