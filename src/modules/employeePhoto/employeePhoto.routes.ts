import { Router, Request, Response, NextFunction } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import { createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import getUploadMiddleware from "../../config/fileUploads";
import { User } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { getCompanyScopedChildUserIds, dropFellowAdmins } from "../shared/userHierarchy";

// ============================================================
// Employee photo, set by the company owner / an admin.
//
//   PATCH  /admin|/api/users/:userId/photo   multipart field "photo"
//   DELETE /admin|/api/users/:userId/photo   remove it
//
// Same storage and column as the person's own profile photo
// (/admin/updateProfile → users.profile). JPG / PNG / WEBP, 5 MB max.
// Only for employees and managers on the caller's team.
// ============================================================

const router = Router();

const IMAGE_TYPES = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
const MAX_MB = 5;
const upload = getUploadMiddleware("image", MAX_MB, 1, { allowedMimeTypes: IMAGE_TYPES });

// multer errors → a clear 400 instead of a 500.
const photoUpload = (req: Request, res: Response, next: NextFunction) =>
  upload.single("photo")(req, res, (err: any) => {
    if (!err) return next();
    const message =
      err?.message === "UNSUPPORTED_FILE_TYPE"
        ? "Only JPG, PNG or WEBP images can be uploaded"
        : err?.code === "LIMIT_FILE_SIZE"
          ? `The photo must be ${MAX_MB} MB or smaller`
          : err?.code === "LIMIT_UNEXPECTED_FILE"
            ? 'Send the image in the "photo" field'
            : "Couldn't upload the photo";
    return res.status(400).json({ success: false, code: 400, message, data: {} });
  });

const callerOf = (req: Request) => {
  const u = req.userData as JwtPayload;
  return {
    userId: Number((u as any).userId),
    role: String((u as any).role),
    companyId: (u as any).companyId ? Number((u as any).companyId) : null,
  };
};

const findTarget = async (req: Request) => {
  const caller = callerOf(req);
  const targetId = Number(req.params.userId);
  if (!Number.isInteger(targetId) || targetId <= 0) throw new ServiceError("Valid userId is required");
  const target: any = await User.findByPk(targetId, { attributes: ["id", "firstName", "lastName", "email", "role", "status", "profile"] });
  if (!target) throw new ServiceError("User not found", 404);
  if (!["employee", "manager"].includes(target.role)) throw new ServiceError("A photo can only be set for an employee or a manager");
  if (target.status === "delete") throw new ServiceError("This user has been deleted");
  const team = await dropFellowAdmins(caller.userId, await getCompanyScopedChildUserIds(caller.userId, caller.companyId));
  if (!team.includes(targetId)) throw new ServiceError("This person is not on your team", 403);
  return target;
};

const shape = (t: any) => ({
  userId: t.id,
  name: [t.firstName, t.lastName].filter(Boolean).join(" ") || t.email,
  profile: t.profile || null,
});

// Check the person BEFORE the upload, so nothing reaches storage for a
// request that is going to be refused.
const checkTarget = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.locals.photoTarget = await findTarget(req);
    next();
  } catch (error) {
    handleServiceError(res, error);
  }
};

router.patch("/users/:userId/photo", tokenCheck, authorizeRoles("admin", "user"), checkTarget, photoUpload, async (req: Request, res: Response) => {
  try {
    const target = res.locals.photoTarget;
    const file: any = (req as any).file;
    if (!file?.location) throw new ServiceError('Choose an image to upload (field "photo")');
    target.profile = file.location;
    await target.save();
    createSuccess(res, "Photo updated", shape(target));
  } catch (error) {
    handleServiceError(res, error);
  }
});

router.delete("/users/:userId/photo", tokenCheck, authorizeRoles("admin", "user"), async (req: Request, res: Response) => {
  try {
    const target = await findTarget(req);
    target.profile = null;
    await target.save();
    createSuccess(res, "Photo removed", shape(target));
  } catch (error) {
    handleServiceError(res, error);
  }
});

export default router;
