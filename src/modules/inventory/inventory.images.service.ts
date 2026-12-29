import { v4 as uuidv4 } from "uuid";
import { sequelize, SubCategory } from "../../config/dbConnection";
import { uploadBufferToSpaces, deleteFromSpaces } from "../../config/spaces";
import { ServiceError } from "../shared/serviceError";
import { Actor } from "./inventory.service";
import { assertOwnItem } from "./inventory.catalog.service";

// ============================================================
// Inventory item photos (sub_categories.images, migration 0078).
//
// Admin / account owner of the item's inventory only (assertOwnItem: 403
// for other roles, 404 for another company's item). Files arrive in memory
// and are only sent to DO Spaces after the caller, the count and the real
// file type are checked — a refused request never leaves a file behind.
// Up to MAX_IMAGES per item; JPEG, PNG or WebP, MAX_IMAGE_MB each.
// ============================================================

export const MAX_IMAGES = 8;
export const MAX_IMAGE_MB = 5;

const TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  "image/jpeg": { ext: "jpg", magic: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": { ext: "png", magic: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/webp": { ext: "webp", magic: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" },
};
export const ALLOWED_IMAGE_TYPES = Object.keys(TYPES);

export interface ItemImage {
  id: string;
  key: string;
  url: string;
  name: string;
  size: number;
  contentType: string;
  uploadedAt: string;
  uploadedBy: number;
}

const imagesOf = (item: any): ItemImage[] => (Array.isArray(item?.images) ? item.images : []);

export const uploadItemImages = async (actor: Actor, rawItemId: unknown, files: Express.Multer.File[] | undefined) => {
  const { item } = await assertOwnItem(actor, rawItemId);
  const list = Array.isArray(files) ? files : [];
  if (list.length === 0) throw new ServiceError('Choose at least one photo (field "images")');

  const current = imagesOf(item);
  if (current.length + list.length > MAX_IMAGES) {
    const left = Math.max(0, MAX_IMAGES - current.length);
    throw new ServiceError(
      left === 0
        ? `This item already has ${MAX_IMAGES} photos — remove one first.`
        : `An item can have up to ${MAX_IMAGES} photos. You can add ${left} more.`,
      400,
      { code: "TOO_MANY_IMAGES", max: MAX_IMAGES, current: current.length }
    );
  }
  // The real content, not only the browser's MIME type.
  for (const f of list) {
    const type = TYPES[f.mimetype];
    if (!type || !type.magic(f.buffer)) {
      throw new ServiceError(`"${f.originalname}" isn't a JPEG, PNG or WebP image.`, 400, { code: "UNSUPPORTED_FILE_TYPE" });
    }
  }

  const uploaded: ItemImage[] = [];
  try {
    for (const f of list) {
      const key = `salesvera/inventory/${item.id}/${uuidv4()}.${TYPES[f.mimetype].ext}`;
      const url = await uploadBufferToSpaces(key, f.buffer, f.mimetype);
      uploaded.push({
        id: uuidv4(),
        key,
        url,
        name: String(f.originalname || "photo").slice(0, 120),
        size: f.size,
        contentType: f.mimetype,
        uploadedAt: new Date().toISOString(),
        uploadedBy: Number(actor.userId),
      });
    }
    // Append under a row lock so two uploads at once can't drop each other's photos.
    const images = await sequelize.transaction(async (transaction) => {
      const row: any = await SubCategory.findByPk(Number(item.id), { lock: transaction.LOCK.UPDATE, transaction });
      const now = imagesOf(row);
      if (now.length + uploaded.length > MAX_IMAGES) {
        throw new ServiceError(`An item can have up to ${MAX_IMAGES} photos.`, 400, { code: "TOO_MANY_IMAGES" });
      }
      const next = [...now, ...uploaded];
      await row.update({ images: next }, { transaction });
      return next;
    });
    return { itemId: Number(item.id), images };
  } catch (error) {
    // Nothing saved → take back what was already sent to storage.
    await Promise.all(uploaded.map((u) => deleteFromSpaces(u.key).catch(() => undefined)));
    throw error;
  }
};

export const deleteItemImage = async (actor: Actor, rawItemId: unknown, imageId: unknown) => {
  const { item } = await assertOwnItem(actor, rawItemId);
  const id = String(imageId || "");
  const removed = await sequelize.transaction(async (transaction) => {
    const row: any = await SubCategory.findByPk(Number(item.id), { lock: transaction.LOCK.UPDATE, transaction });
    const now = imagesOf(row);
    const hit = now.find((i) => i.id === id);
    if (!hit) throw new ServiceError("Photo not found", 404);
    await row.update({ images: now.filter((i) => i.id !== id) }, { transaction });
    return { hit, images: now.filter((i) => i.id !== id) };
  });
  // Best effort: the record no longer points at the file either way.
  await deleteFromSpaces(removed.hit.key).catch(() => undefined);
  return { itemId: Number(item.id), images: removed.images };
};

// After an item is deleted: remove its photo files (best effort).
export const removeImageFiles = async (images: unknown) => {
  const list: ItemImage[] = Array.isArray(images) ? images : [];
  await Promise.all(list.map((i) => (i?.key ? deleteFromSpaces(i.key).catch(() => undefined) : undefined)));
};
