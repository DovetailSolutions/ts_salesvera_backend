import { QueryTypes } from "sequelize";
import { Readable } from "stream";
import { sequelize } from "../../config/dbConnection";
import { deleteFromSpaces, getObjectFromSpaces, buildSpacesUrl, SpacesFile } from "../../config/spaces";
import { sendNotification } from "../../config/notificationService";
import { NotificationType } from "../../app/model/Notification";
import { ServiceError } from "../shared/serviceError";
import { resolveUserCompanyId } from "../shared/rootCompany";
import { getAccessibleCompanyIds } from "../shared/companyAccess";
import {
  getCompanyScopedChildUserIdsFast,
  getCompanyScopedOrgWideUserIds,
} from "../shared/userHierarchy";
import {
  CATEGORY_LABELS,
  DocumentCategory,
  assertFileSize,
  assertOnlyEditableFields,
  canChangeDocument,
  canManageDocuments,
  parseBoolean,
  parseCategory,
  parseDescription,
  parseDocumentId,
  parseListFilters,
  parseTitle,
  resolveFileMimeType,
} from "./document.validation";

// ============================================================
// Document Collection — brochures, price lists, catalogs, policies and
// other company documents.
//
//   owner ("user") / admin   every document of the company: upload, edit,
//                            replace, activate/deactivate, delete
//   manager                  upload; edit / delete only what they uploaded
//   employee                 browse, preview, download, share — active
//                            documents of their own (root) company only
//
// On top of this the caller needs document:view / create / update / delete
// (checked in document.routes.ts). Files live in DigitalOcean Spaces; the
// replaced / deleted object is removed from Spaces too.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

export interface DocumentRow {
  id: number;
  companyId: number;
  title: string;
  description: string | null;
  category: DocumentCategory;
  fileUrl: string;
  fileKey: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  isActive: boolean;
  uploadedBy: number | null;
  createdAt: string;
  updatedAt: string;
}

const isEmployee = (c: Caller) => c.role === "employee";

/** Best-effort removal of a Spaces object — never fails the request. */
const removeObject = async (key: string | null | undefined) => {
  if (!key) return;
  try {
    await deleteFromSpaces(key);
  } catch (err) {
    console.error("documents: could not delete Spaces object", key, err);
  }
};

/** Discard a just-uploaded file when the request is refused after the upload. */
export const discardUpload = async (file?: SpacesFile | null) => removeObject(file?.key);

/**
 * The company the request works in. Employees: always their own (root)
 * company. Others: their active company, or ?companyId= when it is one of
 * the companies they are linked to (an owner with several companies).
 */
export const resolveCompany = async (caller: Caller, requested?: unknown): Promise<number> => {
  let own = caller.companyId;
  if (!own) own = await resolveUserCompanyId(caller.userId);

  const wanted = requested !== undefined && requested !== null && requested !== "" ? Number(requested) : null;
  if (wanted && !isEmployee(caller) && wanted !== own) {
    if (!Number.isInteger(wanted) || wanted <= 0) throw new ServiceError("Invalid company", 400);
    const allowed = await getAccessibleCompanyIds(caller.userId, caller.role, own);
    if (allowed !== null && !allowed.includes(wanted)) {
      throw new ServiceError("You don't have access to this company", 403);
    }
    return wanted;
  }
  if (!own) throw new ServiceError("No company is associated with your account", 403);
  return own;
};

const SELECT_DOC = `
  SELECT d.*, NULLIF(TRIM(CONCAT_WS(' ', u."firstName", u."lastName")), '') AS "uploadedByName"
    FROM "company_documents" d
    LEFT JOIN "users" u ON u."id" = d."uploadedBy"`;

const present = (row: any) => {
  if (!row) return row;
  return {
    id: Number(row.id),
    companyId: Number(row.companyId),
    title: row.title,
    description: row.description ?? null,
    category: row.category,
    categoryLabel: CATEGORY_LABELS[row.category as DocumentCategory] ?? "Other",
    fileUrl: row.fileUrl,
    fileName: row.fileName,
    mimeType: row.mimeType,
    fileSize: Number(row.fileSize),
    isActive: Boolean(row.isActive),
    uploadedBy: row.uploadedBy == null ? null : Number(row.uploadedBy),
    uploadedByName: row.uploadedByName ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
};

const withAbilities = (caller: Caller, row: any) => {
  const doc = present(row);
  const canChange = canChangeDocument(caller, { uploadedBy: doc.uploadedBy });
  return { ...doc, canEdit: canChange, canDelete: canChange };
};

const findDocument = async (caller: Caller, id: number, companyId: number) => {
  const [row]: any[] = await sequelize.query(`${SELECT_DOC} WHERE d."id" = :id AND d."companyId" = :companyId`, {
    replacements: { id, companyId },
    type: QueryTypes.SELECT,
  });
  // Employees never see inactive documents; to them they do not exist.
  if (!row || (isEmployee(caller) && !row.isActive)) throw new ServiceError("Document not found", 404);
  return row;
};

// ── Read ──────────────────────────────────────────────────────────────────
export const listDocuments = async (caller: Caller, query: any) => {
  const companyId = await resolveCompany(caller, query?.companyId);
  const f = parseListFilters(query, isEmployee(caller));

  const where: string[] = [`d."companyId" = :companyId`];
  const replacements: Record<string, any> = { companyId };
  if (f.activeOnly) where.push(`d."isActive" = TRUE`);
  if (f.category) {
    where.push(`d."category" = :category`);
    replacements.category = f.category;
  }
  if (f.search) {
    where.push(`(d."title" ILIKE :search OR d."description" ILIKE :search OR d."fileName" ILIKE :search)`);
    replacements.search = `%${f.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  }
  const whereSql = where.join(" AND ");

  const [rows, countRows, categoryRows]: [any[], any[], any[]] = await Promise.all([
    sequelize.query(`${SELECT_DOC} WHERE ${whereSql} ORDER BY d."updatedAt" DESC, d."id" DESC LIMIT :limit OFFSET :offset`, {
      replacements: { ...replacements, limit: f.limit, offset: (f.page - 1) * f.limit },
      type: QueryTypes.SELECT,
    }),
    sequelize.query(`SELECT COUNT(*)::int AS "total" FROM "company_documents" d WHERE ${whereSql}`, {
      replacements,
      type: QueryTypes.SELECT,
    }),
    // Per-category counts for the filter chips (ignores the category filter itself).
    sequelize.query(
      `SELECT d."category", COUNT(*)::int AS "count" FROM "company_documents" d
        WHERE d."companyId" = :companyId ${f.activeOnly ? `AND d."isActive" = TRUE` : ""}
        GROUP BY d."category"`,
      { replacements: { companyId }, type: QueryTypes.SELECT }
    ),
  ]);

  const total = Number(countRows[0]?.total ?? 0);
  return {
    documents: rows.map((r) => withAbilities(caller, r)),
    categoryCounts: Object.fromEntries(categoryRows.map((r: any) => [r.category, Number(r.count)])),
    pagination: { page: f.page, limit: f.limit, total, totalPages: Math.max(1, Math.ceil(total / f.limit)) },
  };
};

export const getDocument = async (caller: Caller, rawId: unknown, query?: any) => {
  const id = parseDocumentId(rawId);
  const companyId = await resolveCompany(caller, query?.companyId);
  return withAbilities(caller, await findDocument(caller, id, companyId));
};

/** The file as a stream, with the headers the route sets. */
export const openDocumentFile = async (caller: Caller, rawId: unknown, query?: any) => {
  const id = parseDocumentId(rawId);
  const companyId = await resolveCompany(caller, query?.companyId);
  const row = await findDocument(caller, id, companyId);
  let obj;
  try {
    obj = await getObjectFromSpaces(row.fileKey);
  } catch (err: any) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) {
      throw new ServiceError("The file of this document is missing. Ask an admin to upload it again.", 404);
    }
    throw err;
  }
  return {
    stream: obj.Body as Readable,
    contentLength: obj.ContentLength ?? Number(row.fileSize),
    mimeType: row.mimeType as string,
    fileName: row.fileName as string,
  };
};

// ── Write ─────────────────────────────────────────────────────────────────
const assertCanManage = (caller: Caller) => {
  if (!canManageDocuments(caller.role)) {
    throw new ServiceError("Only admins and managers can manage documents", 403);
  }
};

const fileFields = (file: SpacesFile) => {
  const mimeType = resolveFileMimeType(file.originalname, file.mimetype);
  const fileSize = assertFileSize(file.size);
  return {
    fileUrl: file.location || buildSpacesUrl(file.key),
    fileKey: file.key,
    fileName: String(file.originalname).slice(0, 255),
    mimeType,
    fileSize,
  };
};

export const createDocument = async (caller: Caller, body: any, file?: SpacesFile) => {
  try {
    assertCanManage(caller);
    if (!file) throw new ServiceError('Choose a file to upload (form field "file")', 400);
    const companyId = await resolveCompany(caller, body?.companyId);
    const title = parseTitle(String(body?.title ?? "").trim() || stripExtension(file.originalname))!;
    const category = parseCategory(body?.category ?? "other")!;
    const description = parseDescription(body?.description) ?? null;
    const isActive = parseBoolean(body?.isActive, "isActive") ?? true;
    const notify = parseBoolean(body?.notify, "notify") ?? false;
    const f = fileFields(file);

    const [rows]: any = await sequelize.query(
      `INSERT INTO "company_documents"
         ("companyId", "title", "description", "category", "fileUrl", "fileKey", "fileName", "mimeType", "fileSize", "isActive", "uploadedBy", "createdAt", "updatedAt")
       VALUES (:companyId, :title, :description, :category, :fileUrl, :fileKey, :fileName, :mimeType, :fileSize, :isActive, :uploadedBy, NOW(), NOW())
       RETURNING "id"`,
      { replacements: { companyId, title, description, category, ...f, isActive, uploadedBy: caller.userId } }
    );
    const id = Number(rows[0].id);
    const doc = withAbilities(caller, await findDocument(caller, id, companyId));
    if (notify && isActive) void notifyCompany(caller, companyId, doc);
    return doc;
  } catch (err) {
    await discardUpload(file);
    throw err;
  }
};

export const updateDocument = async (caller: Caller, rawId: unknown, body: any, file?: SpacesFile) => {
  try {
    assertCanManage(caller);
    const id = parseDocumentId(rawId);
    const input = { ...(body ?? {}) };
    delete input.companyId;
    assertOnlyEditableFields(input);
    const companyId = await resolveCompany(caller, body?.companyId);
    const row = await findDocument(caller, id, companyId);
    if (!canChangeDocument(caller, row)) {
      throw new ServiceError("Managers can only edit documents they uploaded", 403);
    }

    const sets: string[] = [];
    const replacements: Record<string, any> = { id, companyId };
    const title = parseTitle(input.title, false);
    if (title !== undefined) { sets.push(`"title" = :title`); replacements.title = title; }
    const description = parseDescription(input.description);
    if (description !== undefined) { sets.push(`"description" = :description`); replacements.description = description; }
    const category = parseCategory(input.category, false);
    if (category !== undefined) { sets.push(`"category" = :category`); replacements.category = category; }
    const isActive = parseBoolean(input.isActive, "isActive");
    if (isActive !== undefined) { sets.push(`"isActive" = :isActive`); replacements.isActive = isActive; }
    if (file) {
      const f = fileFields(file);
      sets.push(`"fileUrl" = :fileUrl`, `"fileKey" = :fileKey`, `"fileName" = :fileName`, `"mimeType" = :mimeType`, `"fileSize" = :fileSize`);
      Object.assign(replacements, f);
    }
    if (!sets.length) throw new ServiceError("Nothing to update", 400);

    await sequelize.query(
      `UPDATE "company_documents" SET ${sets.join(", ")}, "updatedAt" = NOW() WHERE "id" = :id AND "companyId" = :companyId`,
      { replacements }
    );
    // The new file is saved: the replaced one is now orphaned.
    if (file && row.fileKey !== file.key) await removeObject(row.fileKey);

    const doc = withAbilities(caller, await findDocument(caller, id, companyId));
    if (file && doc.isActive && parseBoolean(input.notify, "notify")) void notifyCompany(caller, companyId, doc, true);
    return doc;
  } catch (err) {
    await discardUpload(file);
    throw err;
  }
};

export const deleteDocument = async (caller: Caller, rawId: unknown, query?: any) => {
  assertCanManage(caller);
  const id = parseDocumentId(rawId);
  const companyId = await resolveCompany(caller, query?.companyId);
  const row = await findDocument(caller, id, companyId);
  if (!canChangeDocument(caller, row)) {
    throw new ServiceError("Managers can only delete documents they uploaded", 403);
  }
  await sequelize.query(`DELETE FROM "company_documents" WHERE "id" = :id AND "companyId" = :companyId`, {
    replacements: { id, companyId },
  });
  await removeObject(row.fileKey);
  return { id };
};

// ── Notifications ─────────────────────────────────────────────────────────
const stripExtension = (name: string) => String(name ?? "").replace(/\.[^.]+$/, "").trim() || "Document";

/** In-app + push notification to everyone in the company (best effort). */
const notifyCompany = async (caller: Caller, companyId: number, doc: { id: number; title: string; categoryLabel: string }, replaced = false) => {
  try {
    const ids = await getCompanyScopedOrgWideUserIds(caller.userId, companyId, getCompanyScopedChildUserIdsFast);
    const recipients = Array.from(new Set(ids)).filter((id) => id !== caller.userId);
    await Promise.all(
      recipients.map((receiverId) =>
        sendNotification({
          receiverId,
          senderId: caller.userId,
          type: NotificationType.SYSTEM,
          title: replaced ? "Document updated" : `New ${doc.categoryLabel.toLowerCase()} shared`,
          body: doc.title,
          data: { type: "document", documentId: String(doc.id) },
        })
      )
    );
  } catch (err) {
    console.error("documents: notification failed", err);
  }
};
