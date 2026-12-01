import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission } from "../../config/checkPermission";
import { badRequest, createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { scanSaleOrderImage } from "./saleOrderScan.service";

// ============================================================
// POST /api/sale-orders/scan   multipart field "image"
// Reads a photo of an order and returns fields to pre-fill the mobile
// "New Sales Order" form. Same permission as creating a sale order.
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

router.post(
  "/sale-orders/scan",
  tokenCheck,
  checkPermission("quotation", "create"),
  handleUpload,
  async (req: Request, res: Response) => {
    try {
      if (!req.file) return badRequest(res, "Please attach a photo of the order.");
      const data = await scanSaleOrderImage(req.file.buffer, req.file.mimetype);
      createSuccess(res, "Order details extracted", data);
    } catch (error) {
      handleServiceError(res, error);
    }
  },
);

export default router;
