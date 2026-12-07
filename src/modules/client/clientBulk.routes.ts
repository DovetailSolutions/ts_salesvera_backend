import { Router, Request, Response } from "express";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import { createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { handleInventoryFileUpload } from "../inventory/inventory.upload";
import { actorOf } from "./client.controller";
import * as ClientBulk from "./clientBulk.service";

// Client import / export (admin, owner, manager) — see clientBulk.service.ts.
// Mounted on /admin (web) and /api (mobile app).
const router = Router();
const canUse = [tokenCheck, authorizeRoles("super_admin", "user", "admin", "manager")];

const sendFile = (res: Response, file: { filename: string; contentType: string; body: Buffer; count?: number }) => {
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`);
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Client-Count");
  if (file.count !== undefined) res.setHeader("X-Client-Count", String(file.count));
  res.send(file.body);
};

router.get("/clients/export", ...canUse, async (req: Request, res: Response) => {
  try {
    sendFile(res, await ClientBulk.exportClients(actorOf(req), req.query));
  } catch (error) {
    handleServiceError(res, error);
  }
});

router.get("/clients/import/template", ...canUse, async (req: Request, res: Response) => {
  try {
    sendFile(res, ClientBulk.clientTemplate(actorOf(req), req.query));
  } catch (error) {
    handleServiceError(res, error);
  }
});

router.post("/clients/import/validate", ...canUse, handleInventoryFileUpload, async (req: Request, res: Response) => {
  try {
    const report = await ClientBulk.validateClientImport(actorOf(req), req.file);
    createSuccess(res, report.invalidRows ? `${report.invalidRows} row(s) need fixing` : "File looks good", report);
  } catch (error) {
    handleServiceError(res, error);
  }
});

router.post("/clients/import", ...canUse, handleInventoryFileUpload, async (req: Request, res: Response) => {
  try {
    const result = await ClientBulk.importClients(actorOf(req), req.file);
    const skipped = result.skippedRows ? `, ${result.skippedRows} already existed (skipped)` : "";
    createSuccess(res, `${result.created} client${result.created === 1 ? "" : "s"} imported${skipped}`, result);
  } catch (error) {
    handleServiceError(res, error);
  }
});

export default router;
