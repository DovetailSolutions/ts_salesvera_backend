import { Router, Request, Response, NextFunction } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission } from "../../config/checkPermission";
import getUploadMiddleware from "../../config/fileUploads";
import { SpacesFile } from "../../config/spaces";
import { ServiceError } from "../shared/serviceError";
import * as DocumentService from "./document.service";
import { ALLOWED_UPLOAD_MIME_TYPES, MAX_FILE_MB, contentDisposition } from "./document.validation";

// ============================================================
// Document Collection (brochures & company documents) — mounted on BOTH
// /admin (web) and /api (mobile) in server.ts, same paths and rules:
//
//   GET    /documents                 ?category&search&activeOnly&page&limit
//   GET    /documents/:id             details
//   GET    /documents/:id/download    the file (attachment; ?inline=1 to preview)
//   POST   /documents                 multipart: file + title, category,
//                                     description, isActive, notify
//   PATCH  /documents/:id             JSON or multipart (optional new file)
//   DELETE /documents/:id             record + file in Spaces
//
// Employees only ever see active documents of their own company and can
// never upload / edit / delete (enforced in the service too, whatever
// permissions they hold).
// ============================================================
const router = Router();

const callerOf = (req: Request): DocumentService.Caller => {
  const u = req.userData as JwtPayload;
  return {
    userId: Number(u.userId),
    role: String(u.role),
    companyId: (u as any).companyId ? Number((u as any).companyId) : null,
  };
};

const send = (res: Response, status: number, message: string, data: any = {}) =>
  res.status(status).json({ success: status < 400, code: status, message, data });

const fail = (res: Response, error: unknown) => {
  if (res.headersSent) return res.end();
  if (error instanceof ServiceError) return send(res, error.status || 400, error.message, error.meta ?? {});
  console.error("documents:", error);
  return send(res, 500, "Something went wrong. Please try again.");
};

const handle = (fn: (req: Request, res: Response) => Promise<any>) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (error) {
    fail(res, error);
  }
};

// Single file in the "file" field, straight to Spaces. multer errors → a clear 400.
const upload = getUploadMiddleware("documents", MAX_FILE_MB, 1, { allowedMimeTypes: ALLOWED_UPLOAD_MIME_TYPES });
const fileUpload = (req: Request, res: Response, next: NextFunction) => {
  if (!req.is("multipart/form-data")) return next();
  return upload.single("file")(req, res, (err: any) => {
    if (!err) return next();
    const message =
      err?.message === "UNSUPPORTED_FILE_TYPE"
        ? "Only PDF, Word, Excel, PowerPoint, image (PNG/JPG/WEBP), CSV or TXT files can be uploaded"
        : err?.code === "LIMIT_FILE_SIZE"
          ? `The file must be ${MAX_FILE_MB} MB or smaller`
          : err?.code === "LIMIT_UNEXPECTED_FILE" || err?.code === "LIMIT_FILE_COUNT"
            ? 'Send one file in the "file" field'
            : "Couldn't upload the file";
    if (!(err?.code === "LIMIT_FILE_SIZE" || err?.message === "UNSUPPORTED_FILE_TYPE")) console.error("documents upload:", err);
    return send(res, 400, message);
  });
};

const uploadedFile = (req: Request) => (req as any).file as SpacesFile | undefined;

router.get("/documents", tokenCheck, checkPermission("document", "view"), handle(async (req, res) =>
  send(res, 200, "Documents", await DocumentService.listDocuments(callerOf(req), req.query))));

router.get("/documents/:id/download", tokenCheck, checkPermission("document", "view"), handle(async (req, res) => {
  const file = await DocumentService.openDocumentFile(callerOf(req), req.params.id, req.query);
  const inline = ["1", "true"].includes(String(req.query.inline ?? ""));
  res.setHeader("Content-Type", file.mimeType);
  res.setHeader("Content-Disposition", contentDisposition(file.fileName, inline));
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Type");
  res.setHeader("Cache-Control", "private, no-store");
  if (file.contentLength) res.setHeader("Content-Length", String(file.contentLength));
  file.stream.on("error", (err) => {
    console.error("documents: download stream failed", err);
    res.destroy(err);
  });
  file.stream.pipe(res);
}));

router.get("/documents/:id", tokenCheck, checkPermission("document", "view"), handle(async (req, res) =>
  send(res, 200, "Document", await DocumentService.getDocument(callerOf(req), req.params.id, req.query))));

router.post("/documents", tokenCheck, checkPermission("document", "create"), fileUpload, handle(async (req, res) =>
  send(res, 201, "Document uploaded", await DocumentService.createDocument(callerOf(req), req.body ?? {}, uploadedFile(req)))));

router.patch("/documents/:id", tokenCheck, checkPermission("document", "update"), fileUpload, handle(async (req, res) =>
  send(res, 200, "Document updated", await DocumentService.updateDocument(callerOf(req), req.params.id, req.body ?? {}, uploadedFile(req)))));

router.delete("/documents/:id", tokenCheck, checkPermission("document", "delete"), handle(async (req, res) =>
  send(res, 200, "Document deleted", await DocumentService.deleteDocument(callerOf(req), req.params.id, req.query))));

export default router;
