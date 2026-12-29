import { Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { NextFunction } from "express";
import { createSuccess, badRequest, forbidden, notFound } from "../../app/middlewear/errorMessage";
import * as InventoryImages from "./inventory.images.service";
import { assertOwnItem } from "./inventory.catalog.service";
import { ServiceError } from "../shared/serviceError";
import * as InventoryBulkService from "./inventory.bulk.service";

// ============================================================
// Inventory controller — thin HTTP layer for the bulk item upload. The
// caller always comes from req.userData (resolved by tokenCheck).
// ============================================================

// Upload options: mode=update (multipart field or query) updates items that
// already exist instead of refusing them.
const optionsOf = (req: Request) => {
  const userData = req.userData as JwtPayload;
  const mode = String((req.body as any)?.mode ?? req.query?.mode ?? "").toLowerCase();
  return {
    update: mode === "update" || mode === "upsert",
    companyId: (userData as any)?.companyId ? Number((userData as any).companyId) : null,
  };
};

const actorOf = (req: Request) => {
  const userData = req.userData as JwtPayload;
  return { userId: Number(userData?.userId), role: String(userData?.role) };
};

const handleError = (res: Response, error: unknown) => {
  if (error instanceof ServiceError) {
    if (error.status === 403) return forbidden(res, error.message);
    if (error.status === 404) return notFound(res, error.message);
    // meta carries the row-numbered error report on a refused import.
    return badRequest(res, error.message, error.meta ?? {});
  }
  console.error("Inventory bulk upload error:", error);
  return res.status(500).json({ success: false, code: 500, message: "Something went wrong", data: {} });
};

export const validateBulkItems = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await InventoryBulkService.validateBulkItems(actorOf(req), req.file as Express.Multer.File | undefined, optionsOf(req));
    createSuccess(res, "File checked", result);
  } catch (error) {
    handleError(res, error);
  }
};

export const importBulkItems = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await InventoryBulkService.importBulkItems(actorOf(req), req.file as Express.Multer.File | undefined, optionsOf(req));
    const parts = [`${result.created} item${result.created === 1 ? "" : "s"} added`];
    if (result.updated) parts.push(`${result.updated} updated`);
    createSuccess(res, parts.join(", "), result);
  } catch (error) {
    handleError(res, error);
  }
};

export const exportItems = async (req: Request, res: Response): Promise<void> => {
  try {
    const file = await InventoryBulkService.exportItems(actorOf(req), req.query);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Item-Count");
    res.setHeader("X-Item-Count", String(file.count));
    res.send(file.body);
  } catch (error) {
    handleError(res, error);
  }
};

// Before the photo upload is read: refuse other roles / other companies'
// items without accepting the files.
export const checkItemImageAccess = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    await assertOwnItem(actorOf(req), req.params?.id);
    next();
  } catch (error) {
    handleError(res, error);
  }
};

export const uploadItemImages = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await InventoryImages.uploadItemImages(actorOf(req), req.params?.id, req.files as Express.Multer.File[] | undefined);
    createSuccess(res, "Photos added", result);
  } catch (error) {
    handleError(res, error);
  }
};

export const deleteItemImage = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await InventoryImages.deleteItemImage(actorOf(req), req.params?.id, req.params?.imageId);
    createSuccess(res, "Photo removed", result);
  } catch (error) {
    handleError(res, error);
  }
};
