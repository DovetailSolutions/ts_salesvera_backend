import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission } from "../../config/checkPermission";
import { badRequest, createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { buildTemplate, validateBulkLeave, importBulkLeave, Caller } from "./leaveBulk.service";

// ============================================================
// Bulk leave balances from a CSV / Excel / PDF file — see leaveBulk.service.ts.
// Mounted on /admin. Same permission as the single assign (leave:manage).
//
//   GET  /admin/leave-balance/bulk/template?format=csv|xlsx|pdf&year=2026
//   POST /admin/leave-balance/bulk/validate   multipart: file, year
//   POST /admin/leave-balance/bulk/import     multipart: file, year
// ============================================================

const router = Router();
const MAX_MB = 2;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const name = (file.originalname || "").toLowerCase();
    if ([".csv", ".xlsx", ".pdf"].some((ext) => name.endsWith(ext))) cb(null, true);
    else cb(new Error("UNSUPPORTED_FILE_TYPE"));
  },
}).single("file");

const handleUpload = (req: Request, res: Response, next: NextFunction): void => {
  upload(req, res, (err: any) => {
    if (!err) return next();
    if (err.message === "UNSUPPORTED_FILE_TYPE") badRequest(res, "Only .csv, .xlsx or .pdf files are allowed. Download the template to get the right format.");
    else if (err.code === "LIMIT_FILE_SIZE") badRequest(res, `The file is too large — the maximum is ${MAX_MB} MB.`);
    else if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") badRequest(res, 'Upload a single file in the "file" field.');
    else badRequest(res, "File upload failed. Please try again.");
  });
};

const callerOf = (req: Request): Caller => {
  const u = req.userData as JwtPayload;
  return {
    userId: Number((u as any).userId),
    role: String((u as any).role),
    companyId: (u as any).companyId ? Number((u as any).companyId) : null,
  };
};

const canManage = [tokenCheck, checkPermission("leave", "manage")];

router.get("/leave-balance/bulk/template", ...canManage, async (req: Request, res: Response) => {
  try {
    const t = await buildTemplate(callerOf(req), String(req.query.format || "csv"), req.query.year);
    res.setHeader("Content-Type", t.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${t.filename}"`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    res.send(t.body);
  } catch (error) {
    handleServiceError(res, error);
  }
});

router.post("/leave-balance/bulk/validate", ...canManage, handleUpload, async (req: Request, res: Response) => {
  try {
    const result = await validateBulkLeave(callerOf(req), req.file, req.body?.year);
    createSuccess(res, result.errorRows ? `${result.errorRows} row(s) need fixing` : "File looks good", result);
  } catch (error) {
    handleServiceError(res, error);
  }
});

router.post("/leave-balance/bulk/import", ...canManage, handleUpload, async (req: Request, res: Response) => {
  try {
    const result = await importBulkLeave(callerOf(req), req.file, req.body?.year);
    createSuccess(res, `Leave balances saved for ${result.savedEmployees} employee(s)`, result);
  } catch (error) {
    handleServiceError(res, error);
  }
});

export default router;
