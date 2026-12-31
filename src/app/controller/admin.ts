
import { Op, fn, col, cast,literal, Sequelize, QueryTypes } from "sequelize";
import { assertCancelAllowedForCompany, orderCompanyOf } from "../../modules/saleOrder/saleOrderCancel.service";
import { employeeIdSearchConditions } from "../../modules/shared/employeeIdSearch";
import { dropFellowAdmins, dropDeletedUserIds } from "../../modules/shared/userHierarchy";
import {sequelize} from "../../config/dbConnection";
import { getObjectFromSpaces, SpacesFile } from "../../config/spaces";
import { Readable } from "stream";
import csv from "csv-parser";
import * as XLSX from "xlsx";
import bcrypt from "bcrypt";
import puppeteer from "puppeteer";
import ejs from "ejs";
import fs from "fs";
import path from "path";
import jwt, { JwtPayload } from "jsonwebtoken";
import crypto from "crypto";
import { Request, Response } from "express-serve-static-core";
import { NextFunction } from "express";
import {
  createSuccess,
  getSuccess,
  badRequest,
  forbidden,
  notFound,
  conflict,
} from "../middlewear/errorMessage";
import * as CatalogService from "../../modules/inventory/inventory.catalog.service";
import { removeImageFiles } from "../../modules/inventory/inventory.images.service";
import {
  User,
  Category,
  Meeting,
  MeetingCompany,
  MeetingUser,
  MeetingImage,
  Attendance,
  Leave,
  Expense,
  ExpenseImage,
  // Quotation,
  SubCategory,
  Quotations,
  Company,
  CompanyManager,
  CompanyAdmin,
  Branch,Shift,
  Department,
  Holiday,
  CompanyLeave,
  EmployeeLeaveTypeBalance,
  CompanyBank,
  Invoices,
  RecordSales,
  Permission,
  UserPermission,
  Report,
  Task,
} from "../../config/dbConnection";
import * as Middleware from "../middlewear/comman";
import { sendEmail, forgotpassword } from "../../config/email";
import { invalidatePermissionCache } from "../../config/permissionCache";
import { grantDefaultEmployeePermissions } from "../../modules/shared/defaultPermissions";
import { userHasPermission } from "../../config/checkPermission";
import { getCompanyScopedChildUserIds, getCompanyScopedChildUserIdsFast, collectUserCompanyIds } from "../../modules/shared/userHierarchy";
import { resolveDefaultBranchAndShift, hasCompanyAccess } from "../../modules/shared/companyAccess";
import { getISTDateString, parseISTTime } from "../../modules/shared/dateUtils";
import { getTeamTaskHeadline } from "../../modules/taskDashboard/taskDashboard.service";
import { getISTWeekRange } from "../../modules/meeting/meeting.service";
import { notifyMeetingScheduled } from "../../modules/meeting/meetingNotification";
import { canAccessOwnedRecord } from "../../modules/shared/recordAccess";
import { allocateProformaInvoiceNumber } from "../../modules/shared/proformaInvoiceNumber";
import * as SubscriptionLimit from "../../modules/subscription/subscriptionLimit.service";
import { ServiceError } from "../../modules/shared/serviceError";
import { listSalesPeople, resolveSalesPerson } from "../../modules/salesOrder/salesPerson.service";
import { ATTENDANCE_ACCESS_VALUES, RESTRICTABLE_ROLES } from "../../modules/shared/attendanceAccess";
import { parseJoiningDate, saveJoiningDate } from "../../modules/employeeProfile/joiningDate";
import * as EmployeeProfileService from "../../modules/employeeProfile/employeeProfile.service";
import { getTallyBranchLock } from "../../modules/shared/tallyBranchLock";
import * as ClientService from "../../modules/client/client.service";
import * as ClientController from "../../modules/client/client.controller";
import * as InventoryService from "../../modules/inventory/inventory.service";
import { parseServicePeriod, servicePeriodToSave } from "../../modules/inventory/servicePeriod.rules";

const getPagination = (req: Request) => {
  const page = Number(req.query.page || 1);
  const limit = Number(req.query.limit || 10);
  const offset = (page - 1) * limit;

  return { page, limit, offset };
};

// Shared IST day-boundary helper for admin report/list date-range filters.
// Callers here pass plain "YYYY-MM-DD" strings from a date-range picker.
// Resolves which real IST calendar day that string represents, then returns
// the actual UTC instant for the start (00:00:00.000) or end (23:59:59.999)
// of that day. This fixes two compounding bugs seen throughout this file:
//   1. `new Date(dateStr)` alone lands on that day's UTC midnight, not IST
//      midnight — a plain calendar date is ~5.5h off from the real IST day
//      boundary the admin UI's date picker means.
//   2. Using the SAME instant for both the start and end bound of a range
//      (i.e. never adding a day / end-of-day time) silently truncates the
//      end date to its first instant, excluding virtually the entire last
//      day of the range.
// Building both edges from the explicit-offset IST helpers avoids both,
// regardless of the server's OS timezone.
const getISTDayBoundary = (dateLike: string, edge: "start" | "end"): Date => {
  const istDateStr = getISTDateString(new Date(String(dateLike)));
  const start = parseISTTime(istDateStr, "00:00:00");
  return edge === "start" ? start : new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
};

const generateTempPassword = (): string => {
  return crypto.randomBytes(6).toString("base64").replace(/[+/=]/g, "x");
};

const findUser = async (userId: number) => {
  return User.findOne({
    where: { id: userId },
    attributes: ["id", "firstName", "lastName", "email", "phone", "role"],
  });
};

// Register/Login/Logout/GetProfile/UpdateProfile/UpdatePassword have moved
// to src/modules/auth/ — see auth.controller.ts/service.ts/repository.ts.
// Routes are mounted from server.ts, same URL paths as before.

// MySalePerson used to live here too — a second, independently-maintained
// copy of the same "get my sales team" logic with no company scoping and no
// ownership check on an arbitrary managerId (a real cross-tenant data leak).
// /admin/mysaleperson now routes to the single, correctly-scoped
// implementation in controller/user.ts (see app/router/admin.ts).

export const assignSalesman = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { managerId, saleId } = req.body || {};

    if (!managerId || !saleId) {
      badRequest(res, "managerId & saleId are required");
      return;
    }
    const manager = await User.findOne({ where: { id: managerId } });
    if (!manager) {
      badRequest(res, "Manager not found");
      return;
    }

    if (manager.role !== "manager") {
      badRequest(res, "User is not a manager");
      return;
    }

    const ids = Array.isArray(saleId) ? saleId.map(Number) : [Number(saleId)];
    await (manager as any).setCreatedUsers(ids);
    createSuccess(res, "Salesman assigned");
    return;
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const GetAllUser = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    const { page = 1, limit = 10, search = "", role, shiftId, branchId, departmentId } = req.query;

    // Non-numeric/negative page or limit used to reach the SQL layer as
    // NaN/negative and come back as a raw database error.
    const pageNum = Math.max(1, Math.floor(Number(page)) || 1);
    const limitNum = Math.min(Math.max(1, Math.floor(Number(limit)) || 10), 1000);
    const offset = (pageNum - 1) * limitNum;

    const loggedInId = userData?.userId;
    const loggedInRole = userData?.role;

    // super_admin sees all users; everyone else sees only their descendants (children + grandchildren)
    let idFilter: any;
    if (loggedInRole === "super_admin") {
      idFilter = { [Op.ne]: loggedInId };
    } 
    else {
      // FIX: the who-created-whom hierarchy alone leaks across companies for
      // an admin/manager assigned to more than one — after switching company
      // they still saw every user they ever created, including the other
      // company's staff. Scope the team to the company the caller is acting
      // in (null companyId keeps the previous, unfiltered behavior).
      const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
      const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId));
      if (childIds.length === 0) {
        createSuccess(res, "Users fetched successfully", {
          page: pageNum,
          limit: limitNum,
          total: 0,
          finalRows: [],
        });
        return;
      }
      idFilter = { [Op.in]: childIds };
    }

    const where: any = { id: idFilter };

    // Employees the owner deleted (status "delete") are hidden from everyone;
    // only the owner ("user") / super_admin can list them, with ?deleted=only.
    const canSeeDeleted = loggedInRole === "user" || loggedInRole === "super_admin";
    where.status = canSeeDeleted && req.query.deleted === "only" ? "delete" : { [Op.ne]: "delete" };

    if (role) where.role = role;
    // Optional ?excludeRole=admin — Employee Management sends it when an
    // admin is logged in, so one admin doesn't see other admins there.
    // Not sent by any other caller, so their results are unchanged.
    const excludeRole = typeof req.query.excludeRole === "string" ? req.query.excludeRole.trim() : "";
    if (excludeRole) {
      where.role = role ? { [Op.and]: [{ [Op.eq]: role }, { [Op.ne]: excludeRole }] } : { [Op.ne]: excludeRole };
    }
    if (shiftId) where.shiftId = Number(shiftId);
    if (branchId) where.branchId = Number(branchId);
    if (departmentId) where.departmentId = Number(departmentId);

    // Optional ?reportsTo= — who a person reports to (their "Assigned Under"):
    //   "admin"  → directly under an admin / the owner (not under a manager)
    //   <userId> → directly under that person (e.g. one manager's team)
    const reportsTo = typeof req.query.reportsTo === "string" ? req.query.reportsTo.trim() : "";
    if (reportsTo === "admin") {
      where[Op.and] = [
        ...(where[Op.and] || []),
        { id: { [Op.in]: literal(`(SELECT uc.user_id FROM "UserCreators" uc JOIN users c ON c.id = uc.created_by_user_id WHERE c.role IN ('admin','user','super_admin'))`) } },
      ];
    } else if (/^\d+$/.test(reportsTo)) {
      where[Op.and] = [
        ...(where[Op.and] || []),
        { id: { [Op.in]: literal(`(SELECT uc.user_id FROM "UserCreators" uc WHERE uc.created_by_user_id = ${Number(reportsTo)})`) } },
      ];
    }

    if (search) {
      const term = String(search).trim();
      where[Op.or] = [
        { firstName: { [Op.iLike]: `%${term}%` } },
        { lastName: { [Op.iLike]: `%${term}%` } },
        { email: { [Op.iLike]: `%${term}%` } },
        { phone: { [Op.iLike]: `%${term}%` } },
        // EMP code + company Employee ID (DVT160)
        ...employeeIdSearchConditions(term),
        // "Neha Singh" — full-name searches matched nothing when only the
        // individual name columns were compared.
        Sequelize.where(
          Sequelize.fn("concat_ws", " ", Sequelize.col("User.firstName"), Sequelize.col("User.lastName")),
          { [Op.iLike]: `%${term}%` }
        ),
      ];
    }

    const { rows, count } = await User.findAndCountAll({
      attributes: [
        "id",
        "employeeCode",
        "firstName",
        "lastName",
        "email",
        "phone",
        "role",
        "shiftId",
        "branchId",
        "departmentId",
        "createdAt",
        "canViewAllBranches",
        "attendanceAccess",
        "status",
      ],
      where,
      offset,
      limit: limitNum,
      order: [["createdAt", "DESC"]],
      distinct: true,
      include: [
        {
          model: User,
          as: "creators",
          attributes: ["id", "firstName", "lastName", "email", "phone", "role"],
          through: { attributes: [] },
          required: false,
        },
        {
          model: Company,
          as: "company",
          attributes: ["id", "companyName"],
          required: false,
        },
        {
          model: Company,
          as: "managedCompanies",
          attributes: ["id", "companyName"],
          required: false,
        },
        // FIX: branchId/shiftId were already selected but never joined to
        // their names, so this list could show a raw id at best. Adds the
        // names alongside the existing ids without changing what's returned
        // for anyone who reads branchId/shiftId directly. departmentId gets
        // the same treatment now that User->Department resolves via the
        // right FK (see dbConnection.ts) instead of being left bare.
        { model: Branch, as: "branch", attributes: ["id", "branchName", "branchCode"], required: false },
        { model: Shift, as: "shift", attributes: ["id", "shiftName", "startTime", "endTime"], required: false },
        { model: Department, as: "department", attributes: ["id", "deptName", "deptCode"], required: false },
      ],
    });

    type UserWithCreator = {
      [key: string]: any;
      creator?: any;
    };

    const finalRows: UserWithCreator[] = rows.map((user) => {
      const u = user.get({ plain: true }) as UserWithCreator;

      u.creator = u.creators?.[0] || null;
      delete u.creators;

      return u;
    });

    createSuccess(res, "Users fetched successfully", {
      page: pageNum,
      limit: limitNum,
      total: count,
      finalRows,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// Inventory catalogue writes (categories / items): role + tenant checks live
// in modules/inventory/inventory.catalog.service.ts. Its 403 / 404 / 409
// errors keep their status here; returns false for anything else.
const catalogActor = (req: Request) => {
  const userData = req.userData as JwtPayload;
  return { userId: Number(userData?.userId), role: String(userData?.role) };
};
// Item type (migration 0078): 'product' | 'service', or undefined when the
// request doesn't send one. A service never tracks stock.
const parseItemType = (raw: unknown): "product" | "service" | undefined => {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const v = String(raw).toLowerCase();
  if (v !== "product" && v !== "service") throw new ServiceError("itemType must be 'product' or 'service'");
  return v;
};
const SERVICE_NO_STOCK = "A service has no stock — choose Product to track stock, or switch Track stock off.";

const replyCatalogError = (res: Response, error: unknown): boolean => {
  if (!(error instanceof ServiceError)) return false;
  if (error.status === 403) forbidden(res, error.message);
  else if (error.status === 404) notFound(res, error.message);
  else if (error.status === 409) conflict(res, error.message, error.meta ?? {});
  else badRequest(res, error.message, error.meta ?? {});
  return true;
};

export const AddCategory = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;
    // Managers / employees can't add categories (they used to create one
    // under their own id, outside the company's inventory).
    await CatalogService.requireCatalogEditor(catalogActor(req));
    const { category_name,status } = req.body || {};
    if (!category_name) {
      badRequest(res, "category name is missing");
      return;
    }
    const isCategoryExist = await Middleware.FindByField(
      Category,
      "category_name",
      category_name,
      loggedInId
    );
    if (isCategoryExist) {
      badRequest(res, "A category with this name already exists");
      return;
    }
    const item = await Category.create({
      category_name,
      adminId: loggedInId,
      status: status || "draft",
    });
    createSuccess(res, "category create successfully",item);
  } catch (error) {
    if (replyCatalogError(res, error)) return;
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return;
  }
};
export const getcategory = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;
    const role = userData?.role;

    let ll = loggedInId; // default (admin)

    if (role === "manager" || role === "employee") {
      // Walk up the creator chain until we find an admin
      let currentId = Number(loggedInId);
      while (true) {
        const currentUser = await User.findByPk(currentId, {
          attributes: ["id", "role"],
          include: [
            {
              model: User,
              as: "creators",
              attributes: ["id", "role"],
              through: { attributes: [] },
            },
          ],
        });
        const plain = currentUser?.get({ plain: true }) as any;
        const creator = plain?.creators?.[0];
        if (!creator) {
          if (plain?.role === "admin" || plain?.role === "super_admin") ll = currentId;
          break;
        }
        if (creator.role === "admin" || creator.role === "super_admin") {
          ll = creator.id;
          break;
        }
        currentId = creator.id;
      }
    }

    const data = req.query;
    const item = await Middleware.getCategory(Category, data, "", ll);

    createSuccess(res, "category list", item);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const getCategoryWithSubCategories = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;
    const role = userData?.role;

    let adminId: any = loggedInId;

    if (role === "manager" || role === "employee") {
      let currentId = Number(loggedInId);
      while (true) {
        const currentUser = await User.findByPk(currentId, {
          attributes: ["id", "role"],
          include: [
            {
              model: User,
              as: "creators",
              attributes: ["id", "role"],
              through: { attributes: [] },
            },
          ],
        });
        const plain = currentUser?.get({ plain: true }) as any;
        const creator = plain?.creators?.[0];
        if (!creator) {
          if (plain?.role === "admin" || plain?.role === "super_admin") adminId = currentId;
          break;
        }
        if (creator.role === "admin" || creator.role === "super_admin") {
          adminId = creator.id;
          break;
        }
        currentId = creator.id;
      }
    }

    const categories = await Category.findAll({
      where: { adminId },
      include: [
        {
          model: SubCategory,
          as: "subCategories",
          required: false,
        },
      ],
      order: [["createdAt", "DESC"]],
    });

    const result = categories.map((cat: any) => {
      const catObj = cat.toJSON();
      const subCategories = (catObj.subCategories || []).map((sub: any) => ({
        ...sub,
        tax: sub.text,
        text: undefined,
      }));
      return { ...catObj, subCategories };
    });

    createSuccess(res, "category with sub categories list", result);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const categoryDetails = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;

    if (!id) {
      badRequest(res, "Category ID is missing");
      return;
    }
    const category = await Middleware.getById(Category, Number(id));
    if (!category) {
      badRequest(res, "Category not found");
      return;
    }
    createSuccess(res, "Category details fetched successfully", category);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};
export const UpdateCategory = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    const { category_name, status } = req.body || {};
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;

    if (!id) {
      badRequest(res, "Category ID is missing");
      return;
    }
    // Admin / owner of this inventory only; another company's id → 404.
    const { ownerId } = await CatalogService.assertOwnCategory(catalogActor(req), id);

    if (!category_name && !status) {
      badRequest(res, "Nothing to update");
      return;
    }

    // Only check for duplicate name when category_name is being updated
    if (category_name) {
      const normalizedName = category_name.replace(/\s+/g, "").toLowerCase();
      const isCategoryExist = await Category.findOne({
        where: {
          [Op.and]: [
            Sequelize.where(
              Sequelize.fn("REPLACE", Sequelize.fn("LOWER", Sequelize.col("category_name")), " ", ""),
              normalizedName
            ),
            { adminId: ownerId ?? loggedInId },
            { id: { [Op.ne]: id } },
          ],
        },
      });
      if (isCategoryExist) {
        badRequest(res, "A category with this name already exists");
        return;
      }
    }

    // Build update object with only provided fields
    const updateData: Record<string, any> = {};
    if (category_name) updateData.category_name = category_name;
    if (status) updateData.status = status;

    const updatedCategory = await Middleware.UpdateData(
      Category,
      id,
      updateData
    );
    if (!updatedCategory) {
      badRequest(res, "Category not found");
      return;
    }
    createSuccess(res, "Category updated successfully", updatedCategory);
  } catch (error) {
    if (replyCatalogError(res, error)) return;
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};
export const DeleteCategory = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      badRequest(res, "Category ID is missing");
      return;
    }
    // Only an empty category of the caller's own inventory (409 otherwise):
    // the database cascades a category delete to its items.
    const deleted = await CatalogService.deleteCategory(catalogActor(req), id);
    createSuccess(res, "category delete successfully", deleted);
  } catch (error) {
    if (replyCatalogError(res, error)) return;
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};




export const getMeeting = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const {
      page = "1",
      limit = "10",
      search = "",
      userId,
      date,
      startDate,
      endDate,
      empty,
    } = req.query;

    const userData = req.userData as JwtPayload;

    const loggedInId = Number(userData?.userId);
    const role = userData?.role;
    const callerCompanyId = userData?.companyId
      ? Number(userData.companyId)
      : null;

    if (!loggedInId) {
      badRequest(res, "UserId not found");
      return;
    }

    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Math.max(Number(limit) || 10, 1), 50);
    const offset = (pageNum - 1) * limitNum;

    /**
     * ----------------------------------------------------
     * Find scope user
     * ----------------------------------------------------
     */
    let scopeUserId = loggedInId;

    if (role === "manager") {
      const manager = await User.findByPk(loggedInId, {
        attributes: ["id"],
        include: [
          {
            model: User,
            as: "creators",
            attributes: ["id"],
            through: {
              attributes: [],
            },
          },
        ],
      });

      const managerData = manager?.get({
        plain: true,
      }) as any;

      if (managerData?.creators?.length) {
        scopeUserId = Number(managerData.creators[0].id);
      }
    }

    /**
     * ----------------------------------------------------
     * Get allowed users
     * ----------------------------------------------------
     */
    let allowedIds: number[];

    if (role === "manager") {
      const childIds =
        await getCompanyScopedChildUserIdsFast(
          loggedInId,
          callerCompanyId
        );

      allowedIds = [loggedInId, ...childIds];
    } else {
      const childIds =
        await getCompanyScopedChildUserIdsFast(
          scopeUserId,
          callerCompanyId
        );

      allowedIds = [scopeUserId, ...childIds];
    }

    allowedIds = [...new Set(allowedIds)];

    /**
     * ----------------------------------------------------
     * MeetingUser filter
     * ----------------------------------------------------
     */
    const meetingUserWhere: any = {};

    if (empty === "true") {
      // Client list (Client Management, meeting-scheduler pickers).
      // FIX: a manager used to get their CREATOR's clients (scopeUserId =
      // the admin) — i.e. the admin's whole client pool — and an admin got
      // only that pool, never clients assigned to their team. Now:
      //   admin / owner → every client of the company (pool + assigned)
      //   manager       → only clients assigned to them; with ?userId=<a
      //                   team member> (scheduling for that person), that
      //                   member's clients plus the manager's own (a client
      //                   the manager just created is owned by them)
      //   employee      → only their own
      if (role === "manager") {
        const requestedId = userId ? Number(userId) : null;
        if (requestedId && requestedId !== loggedInId) {
          if (!allowedIds.includes(requestedId)) {
            forbidden(res, "You can only view clients of your own team members");
            return;
          }
          meetingUserWhere.userId = { [Op.in]: [requestedId, loggedInId] };
        } else {
          meetingUserWhere.userId = loggedInId;
        }
      } else if (role === "employee") {
        meetingUserWhere.userId = loggedInId;
      } else {
        meetingUserWhere.userId = { [Op.in]: allowedIds };
      }
    } else if (userId) {
      const requestedId = Number(userId);

      if (!allowedIds.includes(requestedId)) {
        forbidden(
          res,
          "You can only view meetings of your own team members"
        );
        return;
      }

      meetingUserWhere.userId = requestedId;
    } else {
      meetingUserWhere.userId = {
        [Op.in]: allowedIds,
      };
    }

    /**
     * ----------------------------------------------------
     * Search MeetingUser
     * ----------------------------------------------------
     */
    if (search) {
      // %, _ and \ typed by the user are matched literally, not as wildcards.
      const raw = String(search).trim().replace(/\s+/g, " ");
      const searchTerm = `%${raw.replace(/[\\%_]/g, "\\$&")}%`;
      // Phone: compare digits only, so "98100 10411" / "+91 9810010411" match.
      const digits = raw.replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");

      meetingUserWhere[Op.or] = [
        {
          companyName: {
            [Op.iLike]: searchTerm,
          },
        },
        {
          name: {
            [Op.iLike]: searchTerm,
          },
        },
        // The Clients page promises "name, email, phone".
        // Email only for "@…" or 4+ characters: a letter or two would match
        // most addresses (e.g. "v" in "salesverademo.com").
        ...(raw.includes("@") || raw.length >= 4 ? [{ email: { [Op.iLike]: searchTerm } }] : []),
        ...(digits.length >= 3 ? [{ mobile: { [Op.iLike]: `%${digits}%` } }] : []),
      ];
    }

    /**
     * ----------------------------------------------------
     * Meeting date filter
     * ----------------------------------------------------
     */
    let meetingWhere: any = {};

    if (date) {
      meetingWhere.meetingTimeIn = {
        [Op.between]: [
          getISTDayBoundary(String(date), "start"),
          getISTDayBoundary(String(date), "end"),
        ],
      };
    } else if (startDate || endDate) {
      const filter = getDateFilter({
        startDate,
        endDate,
      });

      if (Object.keys(filter).length > 0) {
        meetingWhere.meetingTimeIn = filter;
      }
    }

    /**
     * ----------------------------------------------------
     * Meeting include
     * ----------------------------------------------------
     */
    const meetingInclude: any = {
      model: Meeting,
      required: Boolean(Object.keys(meetingWhere).length),
      separate: true,

      // Meeting.jsx reads row.Meetings[].{id,status,meetingPurpose,
      // scheduledTime,meetingTimeIn,meetingTimeOut,latitude_in,longitude_in,
      // latitude_out,longitude_out,legDistance,totalDistance} plus
      // ManagerDashboard.jsx's createdAt fallback when scheduledTime is
      // null — nothing else off this row is read anywhere in the frontend.
      attributes: [
        "id", "status", "meetingPurpose", "scheduledTime",
        "meetingTimeIn", "meetingTimeOut",
        "latitude_in", "longitude_in", "latitude_out", "longitude_out",
        "legDistance", "totalDistance", "createdAt",
        "meetingInPhoto", "meetingOutPhoto",
      ],

      order: [["meetingTimeIn", "DESC"]],

      include: [
        {
          // MeetingUser is the frozen "Client" entity (see meeting.repository.ts)
          // — left fully unrestricted here, unlike the two models below.
          model: MeetingUser,
          required: false,
        },
        {
          // Meeting.jsx's `mc?.x` chains only ever resolve real columns via
          // mobileNumber/companyEmail/address/city/state/pincode/country —
          // every other alternative in those chains (mc.phone, mc.mobile,
          // mc.postalCode, ...) doesn't exist on this model at all.
          model: MeetingCompany,
          attributes: ["id", "mobileNumber", "companyEmail", "address", "city", "state", "pincode", "country"],
          required: false,
        },
        // {
        //   model: MeetingImage,
        //   required: false,
        // },
      ],
    };

    if (Object.keys(meetingWhere).length) {
      meetingInclude.where = meetingWhere;
    }

    /**
     * ----------------------------------------------------
     * Query
     * ----------------------------------------------------
     */
    const { rows, count } =
      await MeetingUser.findAndCountAll({
        attributes: [
          "id",
          "name",
          "email",
          "mobile",
          "userId",
          "customerType",
          "companyName",
          "status",
          "gstNumber",
          "panNumber",
          "address",
          "city",
          "state",
          "pincode",
          "country",
          "createdAt",
        ],

        where: meetingUserWhere,

        include: [meetingInclude],

        limit: limitNum,
        offset,

        // Newest first; id breaks createdAt ties (a bulk upload creates many
        // clients in the same instant). The meeting list (not empty=true, which
        // is the client list) puts the client with the most recent meeting on
        // top — each row shows its latest meeting, and ordering by client
        // creation buried new meetings with older clients.
        order: [
          ...(empty === "true"
            ? []
            : [[literal(`(SELECT MAX(COALESCE(m."meeting_time_in", m."createdAt")) FROM "meetings" m WHERE m."meeting_user_id" = "MeetingUser"."id")`), "DESC NULLS LAST"] as any]),
          ["createdAt", "DESC"],
          ["id", "DESC"],
        ],
      });

    createSuccess(res, "User Meeting fetched successfully", {
      page: pageNum,
      limit: limitNum,
      total: count,
      totalPages: Math.ceil(count / limitNum),
      rows,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error
        ? error.message
        : "Something went wrong";

    badRequest(res, errorMessage);
  }
};

/**
 * ----------------------------------------------------
 * GET /admin/getmeetingdetails/:id
 * ----------------------------------------------------
 * Single-meeting drill-down for getMeeting's list — the client (MeetingUser),
 * the "visiting company" snapshot (MeetingCompany), every uploaded photo
 * (MeetingImage), and the salesperson who owns the meeting (User), all in
 * one round trip via Sequelize's `include` (no N+1 follow-up queries).
 * Access uses the exact same allowedIds scoping as getMeeting above, so a
 * manager/admin can only open a meeting that already appears in their list.
 */
export const getMeetingDetails = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    const loggedInId = Number(userData?.userId);
    const role = userData?.role;
    const callerCompanyId = userData?.companyId
      ? Number(userData.companyId)
      : null;

    if (!loggedInId) {
      badRequest(res, "UserId not found");
      return;
    }

    const meetingId = Number(req.params.id);
    if (!meetingId || Number.isNaN(meetingId)) {
      badRequest(res, "A valid meeting id is required");
      return;
    }

    /**
     * ----------------------------------------------------
     * Find scope user (mirrors getMeeting)
     * ----------------------------------------------------
     */
    let scopeUserId = loggedInId;

    if (role === "manager") {
      const manager = await User.findByPk(loggedInId, {
        attributes: ["id"],
        include: [
          {
            model: User,
            as: "creators",
            attributes: ["id"],
            through: { attributes: [] },
          },
        ],
      });

      const managerData = manager?.get({ plain: true }) as any;

      if (managerData?.creators?.length) {
        scopeUserId = Number(managerData.creators[0].id);
      }
    }

    let allowedIds: number[];

    if (role === "manager") {
      const childIds = await getCompanyScopedChildUserIdsFast(
        loggedInId,
        callerCompanyId
      );
      allowedIds = [loggedInId, ...childIds];
    } else {
      const childIds = await getCompanyScopedChildUserIdsFast(
        scopeUserId,
        callerCompanyId
      );
      allowedIds = [scopeUserId, ...childIds];
    }

    allowedIds = [...new Set(allowedIds)];

    /**
     * ----------------------------------------------------
     * One optimized query: the meeting plus every related entity the
     * details page needs, scoped to the caller's allowed users so this
     * can't be used to peek at another team's meeting by guessing an id.
     * ----------------------------------------------------
     */
    const meeting = await Meeting.findOne({
      where: {
        id: meetingId,
        userId: { [Op.in]: allowedIds },
      },
      attributes: [
        "id", "userId", "companyId", "meetingUserId",
        "status", "meetingPurpose", "categoryId", "subCategoryId",
        "scheduledTime", "meetingTimeIn", "meetingTimeOut",
        "latitude_in", "longitude_in", "latitude_out", "longitude_out",
        "totalDistance", "legDistance", "pincode", "createdAt",
        "meetingInPhoto", "meetingOutPhoto",
      ],
      include: [
        {
          // Salesperson who owns this meeting
          model: User,
          attributes: ["id", "firstName", "lastName", "email", "phone", "role"],
          required: false,
        },
        {
          // Client entity (frozen — see meeting.repository.ts)
          model: MeetingUser,
          required: false,
        },
        {
          // Visiting-company snapshot for this specific meeting
          model: MeetingCompany,
          required: false,
        },
        {
          // Every photo captured during this meeting
          model: MeetingImage,
          attributes: ["id", "image", "meetingUserId"],
          required: false,
        },
      ],
    });

    if (!meeting) {
      badRequest(res, "Meeting not found");
      return;
    }

    createSuccess(res, "Meeting details fetched successfully", meeting);
  } catch (error) {
    const errorMessage =
      error instanceof Error
        ? error.message
        : "Something went wrong";

    badRequest(res, errorMessage);
  }
};

// ============================================================
// authorizeManagerSalePersonAction — dedicated gate for the two Sale-Person
// management actions that were previously role-gated only (any manager
// could always do these, unconditionally, via authorizeRoles/no gate at
// all — see modules/managerCapabilities/roleCapabilityCatalog.ts's former
// "role:employee:add"/"role:employee:bulk_add" entries). Admin/
// super_admin/user are completely unaffected — this only ever narrows a
// MANAGER's access, and only for the specific action passed in. Existing
// managers are backfilled with both grants in seedPermissions.ts so this
// change doesn't remove access anyone already had on deploy.
// ============================================================
export const authorizeManagerSalePersonAction = (action: "create" | "bulk_create" | "view") => {
  return async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    const userData = req.userData as JwtPayload;
    const role = (userData as any)?.role as string | undefined;

    if (role !== "manager") return next();

    const allowed = await userHasPermission(Number(userData.userId), role, "employee", action);
    if (!allowed) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to perform this action on Sale Persons. Contact your admin.",
      });
    }
    return next();
  };
};

export const BulkAddSalePerson = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    const loginUser = userData?.userId;
    const loginRole = userData?.role;
   console.log(">>>>>>>>>>>>>>",userData)
    if (!loginUser) {
      badRequest(res, "Unauthorized");
      return;
    }

    const { createdBy, branchId, shiftId } = req.body;

    // Validate branchId/shiftId (optional — applied to every row in the
    // batch) belong to the caller's own company, same as assignEmployeeShift
    // — an unvalidated cross-company id here would silently apply another
    // company's geofence/shift config to every bulk-created sale person.
    const callerCompanyId = userData.companyId ? Number(userData.companyId) : null;
    let resolvedBranchId: number | null = null;
    let resolvedShiftId: number | null = null;

    if (branchId !== undefined && branchId !== null && branchId !== "") {
      const branch = await Branch.findByPk(Number(branchId));
      if (!branch || (callerCompanyId && Number((branch as any).companyId) !== callerCompanyId)) {
        badRequest(res, "Branch not found");
        return;
      }
      resolvedBranchId = Number(branchId);
    }

    if (shiftId !== undefined && shiftId !== null && shiftId !== "") {
      const shift = await Shift.findByPk(Number(shiftId));
      if (!shift || (callerCompanyId && Number((shift as any).companyId) !== callerCompanyId)) {
        badRequest(res, "Shift not found");
        return;
      }
      resolvedShiftId = Number(shiftId);
    }

    // Neither given for this batch — default to the company's main branch
    // (its first-ever registered branch) and its first-ever registered
    // shift instead of leaving every bulk-created sale person unassigned.
    if ((resolvedBranchId === null || resolvedShiftId === null) && callerCompanyId) {
      const defaults = await resolveDefaultBranchAndShift(callerCompanyId);
      if (resolvedBranchId === null) resolvedBranchId = defaults.branchId;
      if (resolvedShiftId === null) resolvedShiftId = defaults.shiftId;
    }

    let creatorId: number;

    if (loginRole === "manager") {
      creatorId = Number(loginUser);
    } else {
      if (!createdBy) {
        badRequest(res, "createdBy is required");
        return;
      }

      creatorId = Number(createdBy);

      if (isNaN(creatorId)) {
        badRequest(res, "Invalid createdBy");
        return;
      }

      // FIX: previously createdBy was trusted straight from the request body
      // with no check that it's the caller themself or one of the caller's
      // own subordinates — an admin could attribute the bulk-created
      // employees to a user in a completely different tenant, linking new
      // accounts into that other tenant's hierarchy.
      // Scoped to the caller's ACTIVE company for the same reason branchId/
      // shiftId above are: every row in this batch is stamped with this
      // company's branch/shift, so attributing them to a subordinate who
      // provably belongs to a different company would file company-X accounts
      // under a company-Y manager. Membership-indeterminate subordinates are
      // still accepted (the helper fails open), so legacy accounts with no
      // branch/junction row keep working exactly as before.
      if (creatorId !== Number(loginUser)) {
        const callerChildIds = await getCompanyScopedChildUserIds(Number(loginUser), callerCompanyId);
        if (!callerChildIds.includes(creatorId)) {
          forbidden(res, "createdBy must be yourself or one of your own team members");
          return;
        }
      }
    }

    // Resolve tenantId from the creator so bulk-created users are scoped correctly
    const creatorRecord = await User.findByPk(creatorId, {
      attributes: ["id", "role", "tenantId"],
    }) as any;

    let resolvedTenantId: number | null = null;
    if (creatorRecord) {
      if (creatorRecord.role === "user") {
        resolvedTenantId = creatorRecord.id;
      } else if (creatorRecord.tenantId) {
        resolvedTenantId = creatorRecord.tenantId;
      }
    }

    if (!req.file) {
      badRequest(res, "CSV file is required");
      return;
    }

    const csvFile = req.file as SpacesFile;

    const data = await getObjectFromSpaces(csvFile.key, csvFile.bucket);

    if (!data.Body) {
      badRequest(res, "Unable to read CSV from Spaces");
      return;
    }

    const stream = data.Body as Readable;
    const rows: any[] = [];

    stream
      .pipe(
        csv({
          mapHeaders: ({ header }) => header.trim().toLowerCase(),
        })
      )
      .on("data", (row) => {
        rows.push({
          firstName: row.firstname?.trim() || "",
          lastName: row.lastname?.trim() || "",
          email: row.email?.trim().toLowerCase() || "",
          phone: row.phone?.trim() || "",
          dob: row.dob?.trim() || "",
          // Optional column; blank → the upload date.
          dateOfJoining: row.dateofjoining?.trim() || "",
          // Optional Additional Details columns (Job & Personal, Address,
          // Government IDs, Emergency Contact) — parsed/validated below.
          // Kept off the enumerable row so response payloads stay as before.
          rowNumber: rows.length + 2, // +1 header line, +1 for 1-based rows
        });
        Object.defineProperty(rows[rows.length - 1], "__raw", { value: row, enumerable: false });
      })
      .on("end", async () => {
        try {
          const invalidRows: any[] = [];
          const duplicateInCsv: any[] = [];
          const validRows: any[] = [];
          const seenEmails = new Set<string>();

          // Why each skipped row was skipped (additive response field).
          const invalidRowsDetail: Array<{ row: number; email: string; reason: string }> = [];
          const markInvalid = (r: any, reason: string) => {
            invalidRows.push(r);
            invalidRowsDetail.push({ row: r.rowNumber, email: r.email, reason });
          };
          const extrasByEmail = new Map<string, Record<string, string>>();

          for (const r of rows) {
            // lastName and dob are optional in bulk upload (both nullable);
            // blank values are stored as null and can be filled in later.
            if (!r.lastName) r.lastName = null;
            if (!r.dob) r.dob = null;
            if (
              !r.firstName ||
              !r.email ||
              !r.phone
            ) {
              markInvalid(r, "firstName, email and phone are required");
              continue;
            }
            try {
              r.dateOfJoining = parseJoiningDate(r.dateOfJoining);
            } catch {
              markInvalid(r, "dateOfJoining is not a valid date"); // a date of joining that isn't a valid date
              continue;
            }
            // Additional Details: same rules as the single form. A row with
            // invalid details is skipped whole rather than created half-filled.
            const extra = EmployeeProfileService.parseBulkExtraDetails((r as any).__raw);
            if (extra.error) {
              markInvalid(r, extra.error);
              continue;
            }

            if (seenEmails.has(r.email)) {
              duplicateInCsv.push(r);
              continue;
            }

            seenEmails.add(r.email);
            if (Object.keys(extra.fields).length) extrasByEmail.set(r.email, extra.fields);
            validRows.push(r);
          }

          const existingByEmail = new Map<string, any>();

          if (validRows.length > 0) {
            const existingUsers = await User.findAll({
              where: {
                email: { [Op.in]: validRows.map((r) => r.email) },
                // scope to this tenant so the same email in another tenant is not treated as a duplicate
                ...(resolvedTenantId ? { tenantId: resolvedTenantId } : {}),
              },
              attributes: ["id", "email", "role"],
              include: [
                {
                  model: User,
                  as: "creators",
                  attributes: ["id"],
                  where: { id: creatorId },
                  required: false,
                  through: { attributes: [] },
                },
              ],
            });

            for (const user of existingUsers as any[]) {
              existingByEmail.set(
                user.getDataValue("email"),
                user
              );
            }
          }

          const created: any[] = [];
          const credentialEmails: Array<{ email: string; firstName: string; lastName: string; tempPassword: string }> = [];
          const linkedExisting: any[] = [];
          const skippedDuplicate: any[] = [];
          const skippedRoleMismatch: any[] = [];
          const skippedLimitReached: any[] = [];

          // The count and every insert below run inside ONE per-tenant
          // advisory lock, so a second concurrent upload (or a single-create
          // request racing this one) cannot read the same remaining headroom
          // and overshoot the cap. remaining === null means unlimited.
          //
          // Two distinct outcomes, both intentional:
          //
          //   NO headroom at all — withCreationLimitLock's own assertCanCreate
          //     throws before this callback runs, so the whole upload fails
          //     with 400 + { code: "SUBSCRIPTION_LIMIT_REACHED", limit,
          //     currentUsage }. That is the useful answer when not one row
          //     could ever be accepted: the frontend opens the "limit reached /
          //     request an increase" dialog off that code
          //     (components/AccessLimitReachedModal.jsx) instead of reporting a
          //     "successful" upload that created nothing.
          //
          //   SOME headroom — the rows that fit are created and the rest come
          //     back as skippedLimitReached, alongside the batch's other
          //     per-row skip buckets. Failing the entire CSV because its last
          //     few rows don't fit would throw away valid work.
          //
          // An inactive tenant (expired/suspended) and a tenant with no
          // subscription row are likewise refused up front by that same
          // assert, with SUBSCRIPTION_INACTIVE / NO_SUBSCRIPTION.
          await SubscriptionLimit.withCreationLimitLock("employee", resolvedTenantId, async () => {
            let remaining = await SubscriptionLimit.getRemainingCapacity("employee", resolvedTenantId);

            for (const r of validRows) {
              const existing = existingByEmail.get(r.email);

              if (existing) {
                if (existing.getDataValue("role") !== "employee") {
                  skippedRoleMismatch.push(r);
                  continue;
                }

                const alreadyLinked =
                  ((existing as any).creators || []).length > 0;

                if (alreadyLinked) {
                  skippedDuplicate.push(r);
                  continue;
                }

                await (existing as any).addCreators([creatorId]);

                linkedExisting.push({
                  id: existing.getDataValue("id"),
                  firstName: r.firstName,
                  lastName: r.lastName,
                  email: r.email,
                  phone: r.phone,
                });

                continue;
              }

              // Employee-limit enforcement for the BULK path. Previously
              // absent entirely: this loop inserted one User per CSV row with
              // no subscription check anywhere, so a tenant capped at 50
              // employees could upload a 1000-row CSV and get all 1000 —
              // the single-create path's limit (auth.service.ts's register)
              // was simply not on this code path. Rows past the cap are
              // reported as skippedLimitReached rather than failing the whole
              // upload, matching how every other unusable row in this batch
              // (invalid/duplicate/role-mismatch) is already handled.
              if (remaining !== null && remaining <= 0) {
                skippedLimitReached.push(r);
                continue;
              }

              const tempPassword = generateTempPassword();

              const item = await User.create({
                firstName: r.firstName,
                lastName: r.lastName,
                email: r.email,
                phone: r.phone,
                dob: r.dob,
                password: tempPassword,
                // FIX: was `role: req.body.role` — an unvalidated role taken
                // straight from the request body. This endpoint is reachable
                // by admin and manager (see router/admin.ts's
                // authorizeRoles(...ADMIN_AND_MANAGER) on
                // /bulk-add-saleperson), so either could upload a CSV with
                // role=admin — or role=super_admin — and mint accounts above
                // their own privilege level, while also sidestepping the
                // employee cap by having the rows counted as a different
                // resource. The endpoint's entire purpose is employees
                // (every message, the existing-user role check above, and
                // the response keys all say so), so the role is pinned here
                // rather than taken from the caller.
                role: "employee",
                createdBy: creatorId,
                tenantId: resolvedTenantId,
                branchId: resolvedBranchId,
                shiftId: resolvedShiftId,
              } as any);

              await (item as any).setCreators([creatorId]);

              await saveJoiningDate({
                userId: item.getDataValue("id") as number,
                role: "employee",
                dateOfJoining: r.dateOfJoining,
                companyId: callerCompanyId ? Number(callerCompanyId) : null,
                createdBy: creatorId,
              }).catch((err) => console.error(`Failed to save date of joining for ${r.email}:`, err));

              // Additional Details from the CSV (only for accounts created here;
              // an existing employee who is merely linked keeps their own).
              await EmployeeProfileService.saveBulkExtraDetails(
                item.getDataValue("id") as number,
                extrasByEmail.get(r.email) ?? {},
                { companyId: callerCompanyId ? Number(callerCompanyId) : null, createdBy: creatorId }
              ).catch((err) => console.error(`Failed to save additional details for ${r.email}:`, err));

              credentialEmails.push({ email: r.email, firstName: r.firstName, lastName: r.lastName || "", tempPassword });

              created.push({
                id: item.getDataValue("id"),
                firstName: r.firstName,
                lastName: r.lastName,
                email: r.email,
                phone: r.phone,
                tempPassword,
              });

              if (remaining !== null) remaining -= 1;
            }
          });

          // Default permissions for the new employees — the same employee
          // template the single "Add employee" form applies (config/
          // permissionTemplates.ts), limited to what the uploader holds
          // (you can only grant what you have). Bulk-uploaded employees used
          // to get NO permissions, so they could log in but use nothing.
          // Best effort: the accounts are already created either way.
          let defaultPermissionsGranted = 0;
          const newEmployeeIds = created.map((c) => Number(c.id)).filter(Boolean);
          if (newEmployeeIds.length) {
            try {
              defaultPermissionsGranted = await grantDefaultEmployeePermissions(
                newEmployeeIds,
                Number(loginUser),
                String(loginRole || "")
              );
            } catch (permErr) {
              console.error("Bulk upload: default permission grant failed:", permErr);
            }
          }

          // Send the credentials emails now that the accounts are committed,
          // and record per user whether it went out.
          const emailResults = await Promise.allSettled(
            credentialEmails.map((m) =>
              sendEmail("Welcome to SalesVera - Your Login Credentials", m.tempPassword, m.email, m.firstName, m.lastName)
            )
          );
          const emailFailed: Array<{ email: string; error: string }> = [];
          emailResults.forEach((r, i) => {
            const email = credentialEmails[i].email;
            const row = created.find((c) => c.email === email);
            if (r.status === "fulfilled") {
              if (row) row.emailSent = true;
            } else {
              if (row) row.emailSent = false;
              const reason: any = (r as PromiseRejectedResult).reason;
              emailFailed.push({ email, error: reason?.message || String(reason) });
              console.error(`Failed to send credentials email to ${email}:`, reason);
            }
          });

          createSuccess(res, "Bulk sale person upload completed", {
            defaultPermissionsGranted,
            emailsSent: emailResults.filter((r) => r.status === "fulfilled").length,
            emailsFailed: emailFailed,
            totalCSV: rows.length,
            created: created.length,
            linkedExisting: linkedExisting.length,
            skippedInvalid: invalidRows.length,
            skippedDuplicateInCsv: duplicateInCsv.length,
            skippedDuplicate: skippedDuplicate.length,
            skippedRoleMismatch: skippedRoleMismatch.length,
            skippedLimitReached: skippedLimitReached.length,
            limitReachedSalePersons: skippedLimitReached,
            createdSalePersons: created,
            linkedSalePersons: linkedExisting,
            invalidRowsDetail,
            withAdditionalDetails: created.filter((c) => extrasByEmail.has(c.email)).length,
          });
        } catch (err) {
          // A ServiceError here comes from the subscription/limit layer
          // (no subscription, suspended/expired access). Pass its structured
          // meta through so the frontend can branch on `code` exactly as it
          // does for the single-create path, instead of only getting prose.
          if (err instanceof ServiceError) {
            badRequest(res, err.message, err.meta);
            return;
          }
          badRequest(
            res,
            err instanceof Error
              ? err.message
              : "Bulk sale person upload failed",
            err
          );
        }
      });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const BulkUploads = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    let loginUser = userData?.userId;
    // Correct check for multer.single()
    if (!req.file) {
      badRequest(res, "CSV file is required");
      return;
    }
    const csvFile = req.file as SpacesFile;

    const data = await getObjectFromSpaces(csvFile.key, csvFile.bucket);
    if (!data.Body) {
      badRequest(res, "Unable to read CSV from Spaces");
      return;
    }
    const stream = data.Body as Readable;
    const results: any[] = [];
    stream
      .pipe(
        csv({
          mapHeaders: ({ header }) => header.trim(),
        })
      )
      .on("data", (row) => {
        results.push({
          name: row.name?.trim() || "",
          email: row.email?.trim() || "",
          mobile: row.mobile?.trim() || "",
          customerType: "existing",
          userId: loginUser,
        });
      })
      .on("end", async () => {
        try {
          const uniqueRows: any[] = [];
          const seenEmails = new Set<string>();
          const seenMobiles = new Set<string>();
          let companyOwnerIds: number[] | null = null;
          if (userData?.companyId) {
            const scope = await ClientService.resolveCompanyClientScope(Number(userData.companyId));
            companyOwnerIds = [...Array.from(scope.ownerIds), Number(loginUser)];
          }
          for (const r of results) {
            // FIX: was querying adminId/managerId/personName/mobileNumber/
            // companyEmail — none of those columns exist on MeetingUser at
            // all (real fields are userId/name/mobile/email), so every call
            // threw a DB error before a single row was ever inserted; this
            // upload flow has never actually worked. It also compared
            // against results.map(...) — the WHOLE uploaded batch — instead
            // of just this row's own values, which would have falsely
            // flagged unrelated rows as duplicates of each other even with
            // correct column names. Now the same rule as create-client: a
            // duplicate is a matching email (case-insensitive) or mobile
            // (formatting ignored) on any client of the uploader's company,
            // or on an earlier row of this same file. A row with neither
            // can't collide with anything, so it's always treated as new.
            const email = ClientService.normalizeEmail(r.email);
            // India only for now: store the 10-digit number + "+91".
            const mobile = ClientService.normalizeIndianMobile(r.mobile);
            r.mobile = mobile;
            r.countryCode = ClientService.DEFAULT_COUNTRY_CODE;
            const seenInFile = (email && seenEmails.has(email)) || (mobile && seenMobiles.has(mobile));
            const exists = seenInFile
              || (await ClientService.findDuplicateFields(companyOwnerIds, email, mobile)).length > 0;
            // If NOT found → add to insert list
            if (!exists) {
              uniqueRows.push(r);
              if (email) seenEmails.add(email);
              if (mobile) seenMobiles.add(mobile);
            }
          }

          // Insert ONLY new rows
          if (uniqueRows.length > 0) {
            await MeetingUser.bulkCreate(uniqueRows);
          }

          return createSuccess(res, "Bulk upload successful", {
            totalCSV: results.length,
            inserted: uniqueRows.length,
            duplicatesSkipped: results.length - uniqueRows.length,
          });
        } catch (err) {
          badRequest(res, "file upload error" + err);
          return;
        }
      });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return;
  }
};

// countLeaveDays/rejectLeaveAndRestoreBalance/approveLeave/
// assignLeaveBalance/getEmployeeLeaveBalance/getTeamLeaveBalances live in
// src/modules/leave/ — see leave.controller.ts/service.ts/repository.ts.
// Routes are mounted from server.ts, same URL paths as before.

export const test = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const { page = 1, limit = 10, search = "", role } = req.query;

    const pageNum = Number(page);
    const limitNum = Number(limit);
    const offset = (pageNum - 1) * limitNum;

    const loggedInId = userData?.userId;
    const createdWhere: any = {};

    if (search) {
      createdWhere[Op.or] = [
        { firstName: { [Op.iLike]: `%${search}%` } },
        { lastName: { [Op.iLike]: `%${search}%` } },
        { email: { [Op.iLike]: `%${search}%` } },
        { phone: { [Op.iLike]: `%${search}%` } },
      ];
    }

    if (role) {
      createdWhere.role = role;
    }

    const result = await User.findByPk(loggedInId, {
      attributes: [
        "id",
        "employeeCode",
        "firstName",
        "lastName",
        "email",
        "phone",
        "role",
        "createdAt",
      ],
      include: [
        {
          model: User,
          as: "createdUsers",
          // FIX: branchId/shiftId (and the joined branch/shift names) were
          // never selected here at all, so an admin's team table had no way
          // to show — or even know — where each manager/salesperson was
          // currently posted. Added at both nesting levels (manager row,
          // and the employees nested under each manager).
          attributes: [
            "id",
            "employeeCode",
            "firstName",
            "lastName",
            "email",
            "phone",
            "role",
            "createdAt",
            "branchId",
            "shiftId",
            "departmentId",
            "canViewAllBranches",
          ],
          through: { attributes: [] },
          where: createdWhere,
          required: false,
          order: [["createdAt", "DESC"]],
          include: [
            { model: Branch, as: "branch", attributes: ["id", "branchName", "branchCode"], required: false },
            { model: Shift, as: "shift", attributes: ["id", "shiftName", "startTime", "endTime"], required: false },
        { model: Department, as: "department", attributes: ["id", "deptName", "deptCode"], required: false },
            {
              model: User,
              as: "createdUsers",
              attributes: [
                "id",
                "employeeCode",
                "firstName",
                "lastName",
                "email",
                "phone",
                "role",
                "createdAt",
                "branchId",
                "shiftId",
                "departmentId",
                "canViewAllBranches",
              ],
              through: { attributes: [] },
              required: false,
              include: [
                { model: Branch, as: "branch", attributes: ["id", "branchName", "branchCode"], required: false },
                { model: Shift, as: "shift", attributes: ["id", "shiftName", "startTime", "endTime"], required: false },
        { model: Department, as: "department", attributes: ["id", "deptName", "deptCode"], required: false },
              ],
            },
          ],
        },
        {
          model: Company,
          as: "company",
          attributes: ["id", "companyName"],
        },
      ],
    });

    if (!result) {
      badRequest(res, "User not found");
      return;
    }

    // .toJSON() up front (not after filtering) so every level of the tree is
    // a plain object/array — mutating a nested `createdUsers` array on a
    // still-live Sequelize instance below is unreliable (association data
    // lives in the instance's dataValues, not a plain enumerable property),
    // so operate on the fully-plain tree from the start.
    const userJson = (result as any).toJSON();
    let createdUsers = userJson.createdUsers || [];

    // Owner ("user" role) view only: the query above stops two levels down
    // (owner -> admin -> manager), so employees a MANAGER created never
    // reached the owner's Employee Management list. Fetch that third level
    // and attach it under each manager; the company filter below covers it.
    const isOwner = (userData as any)?.role === "user";
    if (isOwner) {
      const managers = createdUsers.flatMap((a: any) => a.createdUsers || []);
      const managerIds = managers.map((m: any) => Number(m.id));
      if (managerIds.length > 0) {
        const rows: any[] = await (User as any).findAll({
          where: { id: { [Op.in]: managerIds } },
          attributes: ["id"],
          include: [
            {
              model: User,
              as: "createdUsers",
              attributes: [
                "id",
                "employeeCode",
                "firstName",
                "lastName",
                "email",
                "phone",
                "role",
                "createdAt",
                "branchId",
                "shiftId",
                "departmentId",
                "canViewAllBranches",
              ],
              through: { attributes: [] },
              required: false,
              include: [
                { model: Branch, as: "branch", attributes: ["id", "branchName", "branchCode"], required: false },
                { model: Shift, as: "shift", attributes: ["id", "shiftName", "startTime", "endTime"], required: false },
                { model: Department, as: "department", attributes: ["id", "deptName", "deptCode"], required: false },
              ],
            },
          ],
        });
        const employeesByManager = new Map<number, any[]>(
          rows.map((r: any) => {
            const plain = r.get({ plain: true });
            return [Number(plain.id), plain.createdUsers || []];
          })
        );
        managers.forEach((m: any) => {
          m.createdUsers = employeesByManager.get(Number(m.id)) || [];
        });
      }
    }

    // FIX: this endpoint (the "user"-role User Management team list) walked
    // createdBy/createdUsers with NO company filtering at all — a "user"
    // (tenant owner) who owns multiple companies saw every admin/manager
    // they ever created merged into one list regardless of which company
    // was currently selected via the switcher (Admin 1/Company 1 mixed
    // together with Admin 2/Company 2). An "admin" caller's own team is
    // inherently single-company already, so this is a no-op for them.
    // Reuses the same fail-open-on-indeterminate company resolution already
    // used by getCompanyScopedChildUserIds elsewhere, applied here instead
    // of a raw Sequelize include (which can't express "same company as the
    // branch/junction/ownership signals" in one WHERE clause) so the nested
    // admin->manager tree shape callers already depend on is preserved.
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    if (callerCompanyId != null) {
      const level1Ids = createdUsers.map((a: any) => Number(a.id));
      const level2Ids = createdUsers.flatMap((a: any) =>
        (a.createdUsers || []).map((m: any) => Number(m.id))
      );
      // Third level is only present for the owner (see above).
      const level3Ids = createdUsers.flatMap((a: any) =>
        (a.createdUsers || []).flatMap((m: any) => (m.createdUsers || []).map((e: any) => Number(e.id)))
      );
      const companyIdsByUser = await collectUserCompanyIds([...level1Ids, ...level2Ids, ...level3Ids]);

      // Owner ("user" role) view only: an admin who is the designated admin
      // of a company (Company.adminId / company_admins) belongs to exactly
      // those companies. Leftover branch allocations — the primary-branch
      // sync hook only ever adds rows, so moving an admin to another
      // company's branch leaves the old one behind — must not make them show
      // up under a company they no longer administer.
      const adminCompanies = new Map<number, Set<number>>();
      if ((userData as any)?.role === "user" && level1Ids.length > 0) {
        const [designated, links] = await Promise.all([
          (Company as any).findAll({ where: { adminId: { [Op.in]: level1Ids } }, attributes: ["id", "adminId"] }),
          (CompanyAdmin as any).findAll({ where: { adminId: { [Op.in]: level1Ids } }, attributes: ["adminId", "companyId"] }),
        ]);
        const add = (adminId: number, companyId: number) => {
          if (!adminCompanies.has(adminId)) adminCompanies.set(adminId, new Set<number>());
          adminCompanies.get(adminId)!.add(companyId);
        };
        designated.forEach((c: any) => add(Number(c.adminId), Number(c.id)));
        links.forEach((l: any) => add(Number(l.adminId), Number(l.companyId)));
      }

      const belongsToActiveCompany = (id: number) => {
        const designatedFor = adminCompanies.get(id);
        if (designatedFor) return designatedFor.has(callerCompanyId);
        const companies = companyIdsByUser.get(id);
        // Indeterminate membership — keep (fail open), same as
        // getCompanyScopedChildUserIds.
        if (!companies || companies.size === 0) return true;
        return companies.has(callerCompanyId);
      };

      createdUsers = createdUsers
        .filter((a: any) => belongsToActiveCompany(Number(a.id)))
        .map((a: any) => ({
          ...a,
          createdUsers: Array.isArray(a.createdUsers)
            ? a.createdUsers
                .filter((m: any) => belongsToActiveCompany(Number(m.id)))
                .map((m: any) =>
                  Array.isArray(m.createdUsers)
                    ? { ...m, createdUsers: m.createdUsers.filter((e: any) => belongsToActiveCompany(Number(e.id))) }
                    : m
                )
            : a.createdUsers,
        }));
    }

    const total = createdUsers.length;
    // The owner's Employee Management page loads the whole tree once and
    // pages it client-side without sending a limit — cutting it to the
    // default 10 here silently dropped every admin past the tenth (and
    // everyone under them). Only page when a limit was actually asked for.
    if (!isOwner || req.query.limit !== undefined) {
      createdUsers = createdUsers.slice(offset, offset + limitNum);
    }
    userJson.createdUsers = createdUsers;

    createSuccess(res, "Users fetched successfully", {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum),
      user: userJson,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// Admin/super_admin-only toggle (User Management page) — controls whether a
// GET /admin/branch-visibility-mode — whether the caller's active company is
// connected to Tally. When it is, employees/managers see only the main branch
// and the per-user Branch List toggles have no effect (their saved values are
// kept for when Tally is disconnected). See shared/tallyBranchLock.ts.
export const GetBranchVisibilityMode = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const companyId = userData?.companyId ? Number(userData.companyId) : null;
    const lock = await getTallyBranchLock(companyId);
    createSuccess(res, "Branch visibility mode fetched", {
      companyId,
      tallyConnected: !!lock?.tallyConnected,
      mainBranch: lock?.mainBranch ?? null,
      mode: lock?.tallyConnected ? "tally_main_branch" : "per_user_toggle",
    });
  } catch (error) {
    badRequest(res, error instanceof Error ? error.message : "Something went wrong");
  }
};

// employee's own GET /api/getprofile includes the company's full branch
// list. See schemaExtensions.ts's ensureBranchVisibilityToggle and
// app/controller/user.ts's GetProfile for the read side.
export const UpdateBranchVisibility = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;
    const loggedInRole = userData?.role;

    const targetUserId = Number(req.params.userId);
    if (!targetUserId || isNaN(targetUserId)) {
      badRequest(res, "Valid userId is required");
      return;
    }

    const { canViewAllBranches } = req.body || {};
    if (typeof canViewAllBranches !== "boolean") {
      badRequest(res, "canViewAllBranches (boolean) is required");
      return;
    }

    const target = await User.findByPk(targetUserId);
    if (!target) {
      badRequest(res, "User not found");
      return;
    }

    // super_admin may toggle anyone; every other role only their own
    // company-scoped team — same ownership check GetAllUser/test already
    // apply to this same "who can I see/manage" surface.
    if (loggedInRole !== "super_admin") {
      const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
      const childIds = await dropFellowAdmins(Number(loggedInId), await getCompanyScopedChildUserIds(Number(loggedInId), callerCompanyId));
      if (!childIds.includes(targetUserId)) {
        forbidden(res, "This user is not on your team");
        return;
      }
    }

    (target as any).canViewAllBranches = canViewAllBranches;
    await target.save();

    createSuccess(res, "Branch visibility updated successfully", {
      userId: target.id,
      canViewAllBranches: (target as any).canViewAllBranches,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// PATCH /admin/users/:userId/attendance-access  { attendanceAccess: "both" | "mobile" }
// Admin / owner (and super_admin) decide whether one of their own managers or
// employees may mark attendance (punch in/out) from the web AND the mobile
// app, or from the mobile app only. Login is not affected. Enforced at
// punch-in/out — see modules/shared/attendanceAccess.ts.
export const UpdateAttendanceAccess = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = Number(userData?.userId);
    const loggedInRole = userData?.role;

    const targetUserId = Number(req.params.userId);
    if (!targetUserId || isNaN(targetUserId)) {
      badRequest(res, "Valid userId is required");
      return;
    }

    const { attendanceAccess } = req.body || {};
    if (!ATTENDANCE_ACCESS_VALUES.includes(attendanceAccess)) {
      badRequest(res, `attendanceAccess must be one of: ${ATTENDANCE_ACCESS_VALUES.join(", ")}`);
      return;
    }

    const target: any = await User.findByPk(targetUserId, { attributes: ["id", "role", "attendanceAccess", "firstName", "lastName"] });
    if (!target) {
      badRequest(res, "User not found");
      return;
    }
    if (!RESTRICTABLE_ROLES.includes(target.role)) {
      badRequest(res, "Attendance access can only be set for managers and employees");
      return;
    }

    // Only someone on the caller's own company-scoped team (same rule as the
    // Branch List toggle above); super_admin may set anyone.
    if (loggedInRole !== "super_admin") {
      const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
      const childIds = await getCompanyScopedChildUserIds(loggedInId, callerCompanyId);
      if (!childIds.includes(targetUserId)) {
        forbidden(res, "This user is not on your team");
        return;
      }
    }

    target.attendanceAccess = attendanceAccess;
    await target.save();

    createSuccess(res, "Attendance access updated successfully", {
      userId: target.id,
      attendanceAccess: target.attendanceAccess,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const UpdateExpense = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { approvedByAdmin, approvedBySuperAdmin, userId, expenseId } =
      req.body || {};
    // FIX: `role` previously came from req.body — any caller could claim
    // role:"admin" to skip the manager-approval-first gate below. It must
    // come from the server-verified token instead.
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;
    const role = userData?.role;

    // Validate userId
    if (!userId) {
      badRequest(res, "userId is missing");
      return;
    }
    if (!expenseId) {
      badRequest(res, "expenseId is missing");
      return;
    }

    // FIX: previously trusted userId straight from the request body with no
    // check that the employee is on the caller's own team, letting any
    // admin/manager approve another company's expense by ID.
    // Team membership is resolved for the company the caller is currently
    // acting in — the plain hierarchy walk let a multi-company admin/manager
    // keep approving the other company's expenses after switching company.
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, callerCompanyId));
    if (Number(userId) !== loggedInId && !childIds.includes(Number(userId))) {
      forbidden(res, "You can only manage expenses of your own team members");
      return;
    }

    // Get expense record
    const item = await Expense.findOne({ where: { userId, id: expenseId } });

    if (!item) {
      badRequest(res, "Expense record not found");
      return;
    }

    // ---------- Manager Approval ----------
    if (role === "manager") {
      item.approvedByAdmin = approvedByAdmin;
      await item.save();

      createSuccess(res, "Manager approval updated", { expense: item });
      return;
    }

    // ---------- Admin / Super Admin Approval ----------
    // FIX: role now comes from the verified token (see above), so super_admin
    // reaches this branch as itself instead of needing to misreport its role
    // as "admin" in the request body to pass the old body-trusted check.
    if (role === "admin" || role === "super_admin") {
      // Check if manager approved first — unless the claimant has no manager
      // at all (reports straight to an admin/owner): then the admin is the
      // only approver and decides both levels at once. FIX: such claims were
      // stuck forever with "Manager must approve first".
      if (item.approvedByAdmin !== "accepted") {
        const hasManager = (await usersWithManagerAbove([Number(userId)])).has(Number(userId));
        const decision = approvedBySuperAdmin ?? approvedByAdmin;
        if (!hasManager && Number(userId) !== Number(loggedInId) && ["accepted", "rejected", "not_clear"].includes(decision)) {
          item.approvedByAdmin = decision;
          item.approvedBySuperAdmin = decision;
          await item.save();
          createSuccess(res, "Admin approval updated", { expense: item });
          return;
        }
        badRequest(res, "Manager must approve first before admin approval.");
        return;
      }

      item.approvedBySuperAdmin = approvedBySuperAdmin;
      await item.save();

      createSuccess(res, "Admin approval updated", { expense: item });
      return;
    }

    badRequest(res, "Invalid role provided");
    return;


  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return;
  }
};

// export const leaveList = async (req: Request, res: Response): Promise<void> => {
//   try {
//     const userData = req.userData as JwtPayload;
//     const { page = 1, limit = 10, search = "", role } = req.query;

//     const pageNum = Number(page);
//     const limitNum = Number(limit);
//     const offset = (pageNum - 1) * limitNum;

//     const loggedInId = userData?.userId;
//     const mainWhere: any = { id: loggedInId };
//     const createdWhere: any = {};

//     if (search) {
//       createdWhere[Op.or] = [
//         { firstName: { [Op.iLike]: `%${search}%` } },
//         { lastName: { [Op.iLike]: `%${search}%` } },
//         { email: { [Op.iLike]: `%${search}%` } },
//         { phone: { [Op.iLike]: `%${search}%` } },
//       ];
//     }

//     // Get total count
//     const totalCount = await User.count({
//       where: mainWhere,
//       // include: [
//       //   {
//       //     model: User,
//       //     as: "createdUsers",
//       //     where: createdWhere,
//       //     required: false,
//       //   },
//       // ],
//     });

//     const rows = await User.findByPk(loggedInId, {
//       attributes: [
//         "id",
//         "firstName",
//         "lastName",
//         "email",
//         "phone",
//         "role",
//         "createdAt",
//       ],
//       include: [
//         {
//           model: User,
//           as: "createdUsers",
//           attributes: ["id", "firstName", "lastName", "email", "phone", "role","createdAt"],
//           through: { attributes: [] },
//           where: createdWhere,
//           required: false,
//           include: [
//             {
//               model: User,
//               as: "createdUsers",
//               attributes: [
//                 "id",
//                 "firstName",
//                 "lastName",
//                 "email",
//                 "phone",
//                 "role",
//                 "createdAt"
//               ],
//               through: { attributes: [] },
//               where: createdWhere,
//               required: false,
//               include: [
//                 {
//                   model: Leave,
//                   as: "Leaves",
//                   required: false,
//                 },
//               ],
//             },
//           ],
//         },
//       ],
//       order: [["createdAt", "DESC"]],
//     });

//     createSuccess(res, "Users fetched successfully", {
//       page: pageNum,
//       limit: limitNum,
//       total: totalCount,
//       pages: Math.ceil(totalCount / limitNum),
//       user: rows,
//     });
//   } catch (error) {
//       const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";
//     badRequest(res, errorMessage);
//     return;
//   }
// };
// getAllChildUserIds has moved to src/modules/shared/userHierarchy.ts
// (imported below) so the leave/attendance/etc. modules can share it
// instead of duplicating the recursive team-hierarchy walk.

// leaveList/getTodayLeaveRequests have moved to src/modules/leave/ — see
// leave.controller.ts/service.ts/repository.ts.

// Who/what GET /admin/get-expense lists for this caller and query (scope,
// status, category, search, approval flags) — shared with the Excel export
// below so the download always matches what the table shows.
const buildExpenseQuery = async (req: Request) => {
    const userData = req.userData as JwtPayload;
    const loggedInId = Number(userData?.userId) || 0;
    const role = userData?.role;
    const search = req.query.search as string;
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;

    let childIds: number[] = [];
    if (role === "super_admin" && !callerCompanyId) {
      const allUsers = await User.findAll({
        where: { id: { [Op.ne]: loggedInId }, status: { [Op.ne]: "delete" } },
        attributes: ["id"],
      });
      childIds = allUsers.map((u: any) => u.id);
    } else {
      childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId));
    }

    const allUserIds: number[] = [loggedInId, ...childIds];
    const {
      approvedByAdmin, approvedBySuperAdmin, self, userId: queryUserId,
      scope, status, category,
    } = req.query;
    const isAdminRole = role === "admin" || role === "super_admin";

    // scope: "my" = own claims, "team" = everyone below the caller.
    const expenseWhere: any = {
      userId: queryUserId
        ? Number(queryUserId)
        : (self === "true" || self === "1" || scope === "my")
        ? loggedInId
        : scope === "team"
        ? { [Op.in]: childIds }
        : { [Op.in]: allUserIds },
    };
    const and: any[] = [];

    if (approvedByAdmin !== undefined && approvedByAdmin !== "") {
      expenseWhere.approvedByAdmin = approvedByAdmin;
    }

    if (approvedBySuperAdmin !== undefined && approvedBySuperAdmin !== "") {
      expenseWhere.approvedBySuperAdmin = approvedBySuperAdmin;
    }

    // category: whole-value match ignoring case — older claims were saved as
    // both "travel" and "Travel". LIKE wildcards are escaped so this stays an
    // equality check (e.g. "Daily Travel & Mileage" claims only).
    if (typeof category === "string" && category.trim() !== "") {
      expenseWhere.category = { [Op.iLike]: category.trim().replace(/[\\%_]/g, "\\$&") };
    }

    // status: derived from the two approval columns, mirroring the web
    // Expense Management badges. "Pending by Admin" (manager view: admin
    // accepted, super admin still pending) counts as approved for managers
    // and as pending for admins.
    const notEq = (field: string, val: string) => ({
      [Op.or]: [{ [field]: { [Op.ne]: val } }, { [field]: null }],
    });
    const rejected = {
      [Op.or]: [{ approvedByAdmin: "rejected" }, { approvedBySuperAdmin: "rejected" }],
    };
    const bothAccepted = { approvedByAdmin: "accepted", approvedBySuperAdmin: "accepted" };
    const pendingByAdmin = { approvedByAdmin: "accepted", approvedBySuperAdmin: "pending" };

    if (status === "rejected") {
      and.push(rejected);
    } else if (status === "approved") {
      and.push(isAdminRole ? bothAccepted : { [Op.or]: [bothAccepted, pendingByAdmin] });
    } else if (status === "pending") {
      and.push(
        notEq("approvedByAdmin", "rejected"),
        notEq("approvedBySuperAdmin", "rejected"),
        { [Op.or]: [notEq("approvedByAdmin", "accepted"), notEq("approvedBySuperAdmin", "accepted")] }
      );
      if (!isAdminRole) {
        and.push({ [Op.or]: [notEq("approvedByAdmin", "accepted"), notEq("approvedBySuperAdmin", "pending")] });
      }
    }

    // search: employee name/email/phone, or the expense's title, category,
    // location or amount.
    if (search && String(search).trim() !== "") {
      const like = { [Op.iLike]: `%${String(search).trim()}%` };
      const matchedUsers = await User.findAll({
        where: {
          id: { [Op.in]: allUserIds },
          [Op.or]: [{ firstName: like }, { lastName: like }, { email: like }, { phone: like }],
        },
        attributes: ["id"],
      });
      and.push({
        [Op.or]: [
          { userId: { [Op.in]: matchedUsers.map((u: any) => u.id) } },
          { title: like },
          { category: like },
          { location: like },
          { total_amount: like },
          { amount: like },
        ],
      });
    }

    if (and.length) expenseWhere[Op.and] = and;

    return { loggedInId, isAdminRole, allUserIds, expenseWhere };
};

// Which of these users have a manager somewhere above them in the team tree
// (UserCreators, walking up until an admin / owner / super_admin). Those who
// don't report straight to an admin, so their expenses skip the manager step.
const usersWithManagerAbove = async (userIds: number[]): Promise<Set<number>> => {
  const ids = Array.from(new Set(userIds.filter((n) => Number.isInteger(n) && n > 0)));
  if (!ids.length) return new Set();
  const rows: any[] = await sequelize.query(
    `WITH RECURSIVE chain AS (
       SELECT uc.user_id AS start, uc.created_by_user_id AS up, 1 AS depth
         FROM "UserCreators" uc WHERE uc.user_id IN (:ids)
       UNION ALL
       SELECT c.start, uc.created_by_user_id, c.depth + 1
         FROM chain c
         JOIN users u ON u.id = c.up AND u.role NOT IN ('manager', 'admin', 'user', 'super_admin')
         JOIN "UserCreators" uc ON uc.user_id = c.up
        WHERE c.depth < 8
     )
     SELECT DISTINCT c.start FROM chain c JOIN users u ON u.id = c.up WHERE u.role = 'manager'`,
    { replacements: { ids }, type: QueryTypes.SELECT }
  );
  return new Set(rows.map((r) => Number(r.start)));
};

export const GetExpense = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { page, limit, offset } = getPagination(req);
    const { withSummary } = req.query;
    const { loggedInId, allUserIds, expenseWhere } = await buildExpenseQuery(req);

    const { rows, count } = await Expense.findAndCountAll({
      attributes: [
        "id", "userId", "title", "total_amount", "approvedByAdmin", "approvedBySuperAdmin",
        "date", "category", "amount", "description", "location", "totalDistance", "createdAt", "updatedAt"
      ],
      where: expenseWhere,
      limit,
      offset,
      // Newest first; id breaks createdAt ties.
      order: [["createdAt", "DESC"], ["id", "DESC"]],
      distinct: true,
      include: [
        {
          model: ExpenseImage,
          as: "images",
          attributes: ["id", "expenseId", "imageUrl", "createdAt"],
          required: false,
        },
        {
          model: User,
          as: "user",
          attributes: ["id", "firstName", "lastName", "email", "phone", "role"],
          required: false,
        },
      ],
    });

    // withSummary: KPI totals over everything the caller can see, ignoring
    // status/search/scope filters and pagination.
    let summary: any;
    if (withSummary === "true" || withSummary === "1") {
      const num = (c: string) =>
        `CASE WHEN TRIM(${c}) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN TRIM(${c})::numeric ELSE 0 END`;
      const amountSql = `CASE WHEN total_amount IS NOT NULL THEN ${num("total_amount")} ELSE ${num("amount")} END`;
      const isRejected = `("approvedByAdmin" = 'rejected' OR "approvedBySuperAdmin" = 'rejected')`;
      const isApproved = `("approvedByAdmin" = 'accepted' AND "approvedBySuperAdmin" = 'accepted')`;
      const s: any = await Expense.findOne({
        attributes: [
          [fn("COUNT", col("id")), "totalCount"],
          [literal(`COALESCE(SUM(${amountSql}), 0)`), "totalAmount"],
          [literal(`COUNT(*) FILTER (WHERE NOT COALESCE(${isRejected}, false) AND NOT COALESCE(${isApproved}, false))`), "pendingCount"],
          [literal(`COUNT(*) FILTER (WHERE ${isApproved})`), "approvedCount"],
          [literal(`COUNT(*) FILTER (WHERE "userId" = ${loggedInId})`), "myCount"],
        ],
        where: { userId: { [Op.in]: allUserIds } },
        raw: true,
      });
      const totalCount = Number(s?.totalCount) || 0;
      const myCount = Number(s?.myCount) || 0;
      summary = {
        totalCount,
        totalAmount: Number(s?.totalAmount) || 0,
        pendingCount: Number(s?.pendingCount) || 0,
        approvedCount: Number(s?.approvedCount) || 0,
        myCount,
        teamCount: totalCount - myCount,
      };
    }

    // managerApprovalRequired: false when nobody above the claimant is a
    // manager (they report straight to an admin/owner) — the admin then
    // approves in one step (see UpdateExpense).
    const withManager = await usersWithManagerAbove(rows.map((r: any) => Number(r.userId)));
    const data = rows.map((r: any) => ({ ...r.toJSON(), managerApprovalRequired: withManager.has(Number(r.userId)) }));

    res.status(200).json({
      success: true,
      message: "Expense fetched successfully",
      data,
      pagination: {
        totalRecords: count,
        totalPages: Math.ceil(count / limit) || 1,
        currentPage: page,
        limit,
      },
      ...(summary && { summary }),
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// GET /admin/export-expense — Excel of every expense GET /admin/get-expense
// would list for the same filters (scope/status/category/search/userId), no
// paging. Sheet 1 "Employee Totals": one row per employee with claimed /
// approved / pending / rejected sums and a grand total; sheet 2 "Expenses":
// every claim. Search "deepika" → only Deepika's claims and her total.
export const ExportExpense = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { isAdminRole, allUserIds, expenseWhere } = await buildExpenseQuery(req);
    if (req.query.userId && !allUserIds.includes(Number(req.query.userId))) {
      badRequest(res, "You can only export expenses of your own team");
      return;
    }

    const rows: any[] = await Expense.findAll({
      attributes: [
        "id", "userId", "title", "total_amount", "approvedByAdmin", "approvedBySuperAdmin",
        "date", "category", "amount", "description", "location", "totalDistance", "createdAt",
      ],
      where: expenseWhere,
      order: [["createdAt", "DESC"], ["id", "DESC"]],
      include: [
        {
          model: User,
          as: "user",
          attributes: ["id", "employeeCode", "firstName", "lastName", "email", "phone", "role"],
          required: false,
        },
      ],
    });

    const toAmount = (v: any) => {
      const n = Number(String(v ?? "").trim());
      return Number.isFinite(n) ? n : 0;
    };
    // Same status rules as the get-expense status filter / page badges.
    const statusOf = (e: any) => {
      if (e.approvedByAdmin === "rejected" || e.approvedBySuperAdmin === "rejected") return "Rejected";
      if (e.approvedByAdmin === "accepted" && e.approvedBySuperAdmin === "accepted") return "Approved";
      if (!isAdminRole && e.approvedByAdmin === "accepted" && e.approvedBySuperAdmin === "pending") return "Approved";
      return "Pending";
    };
    const nameOf = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "—";
    const round2 = (n: number) => Math.round(n * 100) / 100;

    const detail: any[] = [];
    const totals = new Map<number, any>();
    for (const r of rows) {
      const e = r.get({ plain: true });
      const amount = e.total_amount !== null && e.total_amount !== undefined ? toAmount(e.total_amount) : toAmount(e.amount);
      const status = statusOf(e);
      detail.push({
        "Date": e.date ? String(e.date).slice(0, 10) : String(e.createdAt ?? "").slice(0, 10),
        "Employee Code": e.user?.employeeCode || "",
        "Employee": nameOf(e.user),
        "Email": e.user?.email || "",
        "Phone": e.user?.phone || "",
        "Title": e.title || "",
        "Category": e.category || "",
        "Location": e.location || "",
        "Distance (km)": e.totalDistance ?? "",
        "Amount": round2(amount),
        "Status": status,
        "Description": e.description || "",
      });

      const t = totals.get(e.userId) || {
        "Employee Code": e.user?.employeeCode || "",
        "Employee": nameOf(e.user),
        "Email": e.user?.email || "",
        "Role": e.user?.role || "",
        "Claims": 0,
        "Total Amount": 0,
        "Approved Amount": 0,
        "Pending Amount": 0,
        "Rejected Amount": 0,
      };
      t["Claims"] += 1;
      t["Total Amount"] += amount;
      t[`${status} Amount`] += amount;
      totals.set(e.userId, t);
    }

    const totalRows = [...totals.values()]
      .map((t) => ({
        ...t,
        "Total Amount": round2(t["Total Amount"]),
        "Approved Amount": round2(t["Approved Amount"]),
        "Pending Amount": round2(t["Pending Amount"]),
        "Rejected Amount": round2(t["Rejected Amount"]),
      }))
      .sort((a, b) => b["Total Amount"] - a["Total Amount"]);
    const sum = (k: string) => round2(totalRows.reduce((acc, t) => acc + t[k], 0));
    const grandTotal = sum("Total Amount");
    totalRows.push({
      "Employee Code": "",
      "Employee": "GRAND TOTAL",
      "Email": "",
      "Role": "",
      "Claims": totalRows.reduce((acc, t) => acc + t["Claims"], 0),
      "Total Amount": grandTotal,
      "Approved Amount": sum("Approved Amount"),
      "Pending Amount": sum("Pending Amount"),
      "Rejected Amount": sum("Rejected Amount"),
    });
    detail.push({ "Employee": "TOTAL", "Amount": grandTotal });

    const workbook = XLSX.utils.book_new();
    const totalsSheet = XLSX.utils.json_to_sheet(totalRows);
    totalsSheet["!cols"] = [12, 24, 30, 10, 8, 14, 16, 16, 16].map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(workbook, totalsSheet, "Employee Totals");
    const detailSheet = XLSX.utils.json_to_sheet(detail, {
      header: ["Date", "Employee Code", "Employee", "Email", "Phone", "Title", "Category", "Location", "Distance (km)", "Amount", "Status", "Description"],
    });
    detailSheet["!cols"] = [12, 12, 24, 30, 14, 26, 22, 24, 12, 12, 10, 40].map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(workbook, detailSheet, "Expenses");
    const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;

    // One employee in the result → name the file after them.
    const only = totals.size === 1 ? [...totals.values()][0]["Employee"] : "";
    const slug = only ? `_${String(only).replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "")}` : "";
    const filename = `Expense_Report${slug}_${new Date().toISOString().slice(0, 10)}.xlsx`;

    res.set({
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Export-Row-Count": String(rows.length),
      "Access-Control-Expose-Headers": "Content-Disposition, X-Export-Row-Count",
    });
    res.send(buffer);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// export const getAttendance = async (
//   req: Request,
//   res: Response
// ): Promise<void> => {
//   try {
//     const userData = req.userData as JwtPayload;
//     const loggedInId = userData.userId;
//     const { page, limit, offset } = getPagination(req);

//     const childIds = await getAllChildUserIds(loggedInId);
//     const allUserIds = [loggedInId, ...childIds]; // keep full list

//     const todayStart = new Date();
//     todayStart.setHours(0, 0, 0, 0);

//     const todayEnd = new Date();
//     todayEnd.setHours(23, 59, 59, 999);

//     const leaves = await User.findAll({
//       where: {
//         id: {
//           [Op.in]: allUserIds, // include all child users
//           [Op.ne]: loggedInId, // ❌ exclude logged-in user
//         },
//       },
//       attributes: [
//         "id",
//         "firstName",
//         "lastName",
//         "email",
//         "phone",
//         "role",
//         "createdAt",
//       ],
//       include: [
//         {
//           model: Attendance,
//           as: "Attendances",
//           where: {
//             punch_in: {
//               [Op.between]: [todayStart, todayEnd],
//             },
//           },
//           required: false,
//         },
//       ],
//       order: [["createdAt", "DESC"]],
//     });

//     res.status(200).json({
//       success: true,
//       message: "Attendance fetched successfully",
//       data: leaves,
//       // pagination: {
//       //   totalRecords: count,
//       //   totalPages: Math.ceil(count / limit),
//       //   currentPage: page,
//       //   limit,
//       // },
//     });
//   } catch (error) {
//     const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";
//     badRequest(res, errorMessage);
//   }
// };


// getAttendance/markAttendancePresent have moved to src/modules/attendance/
// — see attendance.controller.ts/service.ts/repository.ts.

// cancelLeaveAndMarkPresent has moved to src/modules/leave/ — see
// leave.controller.ts/service.ts/repository.ts.

// bulkMarkAttendance has moved to src/modules/attendance/ — see
// attendance.controller.ts/service.ts/repository.ts.

const getDateFilter = (query: any) => {
  const { startDate, endDate, lastDays, today } = query;
  const filter: any = {};

  //  between

  // FIX: was `new Date(startDate)` / `new Date(endDate)` directly — a
  // plain "YYYY-MM-DD" string parses to UTC midnight (not real IST
  // midnight), and using that same instant as the END bound truncated the
  // range to the very start of the end date instead of covering it, so a
  // "last day" of any requested range was almost entirely excluded. See
  // getISTDayBoundary above.
  if (startDate && endDate) {
    filter[Op.between] = [getISTDayBoundary(startDate, "start"), getISTDayBoundary(endDate, "end")];
  }
  // only start date
  if (startDate) {
    filter[Op.gte] = getISTDayBoundary(startDate, "start");
  }

  if (endDate) {
    filter[Op.lte] = getISTDayBoundary(endDate, "end");
  }

  if (lastDays) {
    const now = new Date();
    const past = new Date();
    past.setDate(now.getDate() - Number(lastDays));
    filter[Op.between] = [past, now];
  }

  if (today === "true") {
    // FIX: was `new Date(); start.setHours(0,0,0,0)` / `end.setHours(23,59,59,999)`
    // — setHours reads/writes the server process's OWN local timezone, so
    // "today" only meant the real IST calendar day because this dev box's OS
    // timezone happens to be Asia/Kolkata. On a server whose OS timezone is
    // UTC, this would silently window from IST 5:30 AM to the next day's
    // IST 5:29:59 AM instead of real IST midnight-to-midnight. Build the
    // boundaries from the real IST date string via the explicit-offset
    // helper instead so this is correct regardless of server timezone.
    const todayIST = getISTDateString();
    const start = parseISTTime(todayIST, "00:00:00");
    // IST has no DST, so the calendar day is always exactly 24h long — end
    // of day is midnight + 24h - 1ms, no separate parse/getters needed.
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);

    filter[Op.between] = [start, end];
  }
  return filter;
};

// Computes the team HR-ops summary and RETURNS it, rather than writing the
// response. Extracted so other endpoints can embed the same numbers instead
// of duplicating the computation — notably /api/dashboardmobile, which
// merges these team KPIs with the caller's own personal fields for a
// manager. getDashboardSummary below is unchanged in behaviour: it calls
// this and serialises the result exactly as before.
export const buildDashboardSummary = async (userData: JwtPayload) => {
  {
    const loggedInId = userData.userId;
    const callerRole = userData?.role;

    // FIX: every KPI below is derived from this id list, and the plain
    // hierarchy walk has no notion of company — an admin/manager assigned to
    // more than one company kept counting the OTHER company's headcount,
    // attendance, leaves, expenses and meetings after switching company.
    // Scope the team to the company in the caller's active token.
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    // PERF: getCompanyScopedChildUserIdsFast does the identical team walk as
    // getCompanyScopedChildUserIds but batches each hierarchy level into one
    // query instead of one query per user — this endpoint was the slowest
    // consumer of the hierarchy walk, so it gets the fast path while every
    // other caller keeps using the original, unmodified function.
    const fullChildIds = await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId);
    // People-centric counts (headcount, attendance, leave, expenses) leave
    // out employees the owner deleted; business totals (allUserIds) keep
    // their past sales.
    const peopleIds = await dropDeletedUserIds(fullChildIds);
    // Admin dashboard: people figures count ACTIVE accounts only (a
    // deactivated employee is not "team" and can't be present). Other roles
    // keep the previous rule (everyone except deleted).
    // Manager dashboard: same rule as admin (active accounts only) — a
    // deactivated employee was still counted in "My Team" and diluted the
    // attendance rate. Sales totals (allUserIds) still include them.
    const childIds = (callerRole === "admin" || callerRole === "manager") && peopleIds.length
      ? ((await User.findAll({ where: { id: { [Op.in]: peopleIds }, status: "active" }, attributes: ["id"], raw: true })) as any[]).map((r) => Number(r.id))
      : peopleIds;
    // A manager is often personally operational too (holding their own
    // meetings, closing their own quotations/invoices, carrying their own
    // tasks/leave balance) — counting only childIds for those specific
    // fields silently dropped the caller's own contribution, making the
    // dashboard look like it was undercounting. Kept separate from childIds
    // (not merged into it) because several OTHER fields below are genuinely
    // team-only by definition — e.g. you don't approve your own leave/expense,
    // and you're not a member of your own team headcount — see each field
    // below for which id list it uses.
    const allUserIds = [Number(loggedInId), ...fullChildIds];

    // FIX: was `new Date().toISOString().slice(0, 10)` — toISOString()
    // converts to UTC first, which rolls the calendar day backward for any
    // real-world IST time before ~05:30 AM (e.g. at 2:30 AM IST it still
    // reported yesterday's date), so "Present Today" was silently counting
    // yesterday's already-finished attendance instead of today's. This is
    // also NOT safe to fix with local getFullYear()/getMonth()/getDate() —
    // those only resolve to IST because this dev machine's OS timezone
    // happens to be Asia/Kolkata, which isn't guaranteed on the production
    // droplet (cloud Linux images commonly default to UTC). Use the
    // explicit-offset IST helper instead so this is correct everywhere.
    const todayDateOnly = getISTDateString();

    const now = new Date();
    // FIX: weekStart/weekEnd were derived from now.getDay()/now.getDate(),
    // which read the OS process's LOCAL timezone — same risk as
    // todayDateOnly above (correct only because this dev box happens to be
    // set to Asia/Kolkata). Shift `now` by the fixed +5:30 IST offset first
    // so the UTC-getters below read as IST wall-clock time regardless of
    // server timezone, compute the week boundary in that shifted space, then
    // shift back to get the real UTC instants for the Op.between query.
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(now.getTime() + IST_OFFSET_MS);
    const weekStartIST = new Date(nowIST);
    weekStartIST.setUTCDate(nowIST.getUTCDate() - nowIST.getUTCDay());
    weekStartIST.setUTCHours(0, 0, 0, 0);
    const weekStart = new Date(weekStartIST.getTime() - IST_OFFSET_MS);

    const weekEndIST = new Date(weekStartIST);
    weekEndIST.setUTCDate(weekStartIST.getUTCDate() + 6);
    weekEndIST.setUTCHours(23, 59, 59, 999);
    const weekEnd = new Date(weekEndIST.getTime() - IST_OFFSET_MS);

    // ── KPI windows ──────────────────────────────────────────────────────
    // FIX: same UTC-slice bug as todayDateOnly, compounded with a local
    // setDate() call — the old code first shifted `now` by N days using
    // local-timezone getters, then converted that result to UTC and sliced,
    // double-dipping on timezone risk. Subtracting a fixed millisecond
    // offset is timezone-invariant (IST has no DST), so feeding that instant
    // through the same IST-aware helper gives the correct "N calendar days
    // ago" boundary regardless of server timezone.
    const sevenDaysAgoDateOnly = getISTDateString(new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000));
    const thirtyDaysAgoDateOnly = getISTDateString(new Date(now.getTime() - 29 * 24 * 60 * 60 * 1000));

    // FIX: was now.getFullYear() (OS-local-timezone getter, same risk
    // class as above). Derive it from the already-IST-correct
    // todayDateOnly string instead so a leave-balance lookup near
    // midnight IST on Dec 31/Jan 1 can't land on the wrong year.
    const currentYear = Number(todayDateOnly.slice(0, 4));
    // Valid Attendance.status enum values that count as "marked" (present in
    // some form) for rate calculations — "late" is a separate boolean
    // column, not a status value, and isn't included here.
    const MARKED_STATUSES = ["in", "present", "out", "leaveApproved"];
    // Admin dashboard: a window ends today (IST). Leave approved for a future
    // date is stored as an attendance row ahead of time and was being counted.
    // Manager dashboard: same bound — future-dated leaveApproved rows were
    // counted in the manager's 7/30-day attendance and punctuality windows.
    const windowFrom = (from: string) =>
      callerRole === "admin" || callerRole === "manager" ? { [Op.gte]: from, [Op.lte]: todayDateOnly } : { [Op.gte]: from };
    // Two-stage expense approval: approvedByAdmin is actually the MANAGER's
    // sign-off, approvedBySuperAdmin is the admin/super_admin's final
    // sign-off (see UpdateExpense's own enforcement). "Pending" therefore
    // means a different where-clause depending on which stage the caller
    // sits at — a manager still waits on approvedByAdmin, but an admin only
    // has something to do once the manager has already accepted it.
    const pendingExpenseWhere =
      callerRole === "admin" || callerRole === "super_admin"
        ? { userId: { [Op.in]: childIds }, approvedByAdmin: "accepted", approvedBySuperAdmin: "pending" }
        : { userId: { [Op.in]: childIds }, approvedByAdmin: "pending" };

    const [
      presentCount,
      pendingLeaveApprovalCount,
      pendingExpenseCount,
      meetingsThisWeekCount,
      completedQuotationCount,
      completedInvoiceCount,
      attendanceMarkedLast7DaysCount,
      attendanceMarkedLast30DaysCount,
      lateMarkedLast30DaysCount,
      taskTotalCount,
      taskCompletedCount,
      taskOverdueCount,
      leaveBalances,
      headcountByBranchRaw,
    ] = await Promise.all([
      Attendance.count({
        where: {
          employee_id: { [Op.in]: childIds },
          // "out" = already punched out (self-service or the nightly
          // auto-punch-out cron) — still counts as present today, just no
          // longer mid-shift. Only literal "present" undercounts as the day
          // progresses.
          status: { [Op.in]: ["present", "out"] },
          date: todayDateOnly,
        },
      }),
      Leave.count({
        where: {
          employee_id: { [Op.in]: childIds },
          status: "pending",
        },
      }),
      Expense.count({ where: pendingExpenseWhere }),
      Meeting.count({
        where: {
          userId: { [Op.in]: allUserIds },
          // Admin dashboard: meetings SCHEDULED this week (Mon–Sun, IST), the
          // same rule as the Meetings page's "Scheduled This Week". Other
          // roles keep counting meetings created this week.
          ...(callerRole === "admin"
            ? { scheduledTime: { [Op.between]: [getISTWeekRange(now).from, getISTWeekRange(now).to] } }
            : { createdAt: { [Op.between]: [weekStart, weekEnd] } }),
          // A cancelled meeting isn't a real meeting from the caller's point
          // of view — counting it made "Meetings (Week)" show a number the
          // Meetings module itself wouldn't reasonably back up.
          status: { [Op.ne]: "cancelled" },
        },
      }),
      Quotations.count({
        where: {
          userId: { [Op.in]: allUserIds },
          status: "accepted",
        },
      }),
      Invoices.count({
        where: {
          userId: { [Op.in]: allUserIds },
          status: "accepted",
        },
      }),
      // Attendance rate (last 7 days): marked days / (team size * 7) — a
      // simple proxy, not adjusted for holidays/weekends off, matching the
      // "cheap to compute from data already modeled" brief.
      Attendance.count({
        where: {
          employee_id: { [Op.in]: childIds },
          status: { [Op.in]: MARKED_STATUSES },
          date: windowFrom(sevenDaysAgoDateOnly),
        },
      }),
      // Punctuality rate (last 30 days): marked days vs. how many were late.
      Attendance.count({
        where: {
          employee_id: { [Op.in]: childIds },
          status: { [Op.in]: MARKED_STATUSES },
          date: windowFrom(thirtyDaysAgoDateOnly),
        },
      }),
      // FIX: late days must come from the SAME set as the denominator
      // (marked statuses). Counting late rows of any status let "late"
      // exceed "marked" and the KPI went negative (e.g. -58.8%).
      Attendance.count({
        where: {
          employee_id: { [Op.in]: childIds },
          status: { [Op.in]: MARKED_STATUSES },
          late: true,
          date: windowFrom(thirtyDaysAgoDateOnly),
        },
      }),
      // Task velocity
      Task.count({ where: { assignedTo: { [Op.in]: allUserIds } } }),
      Task.count({ where: { assignedTo: { [Op.in]: allUserIds }, status: { [Op.in]: ["completed", "done"] } } }),
      Task.count({
        where: {
          assignedTo: { [Op.in]: allUserIds },
          status: { [Op.notIn]: ["completed", "done", "cancelled"] },
          dueDate: { [Op.lt]: now },
        },
      }),
      // Leave utilization (current year), across every company leave type.
      EmployeeLeaveTypeBalance.findAll({
        where: { employeeId: { [Op.in]: allUserIds }, year: currentYear },
        attributes: ["allocated", "carriedForward", "used"],
        raw: true,
      }),
      // Headcount by branch
      User.findAll({
        where: { id: { [Op.in]: childIds } },
        attributes: ["branchId", [fn("COUNT", col("id")), "count"]],
        group: ["branchId"],
        raw: true,
      }) as unknown as Promise<{ branchId: number | null; count: string }[]>,
    ]);

    const teamSize = childIds.length || 1;
    const attendanceRateLast7Days = Math.round((attendanceMarkedLast7DaysCount / (teamSize * 7)) * 1000) / 10;
    const punctualityRateLast30Days =
      attendanceMarkedLast30DaysCount > 0
        ? Math.min(100, Math.max(0,
            Math.round(((attendanceMarkedLast30DaysCount - lateMarkedLast30DaysCount) / attendanceMarkedLast30DaysCount) * 1000) / 10))
        : null;

    const leaveAllocated = (leaveBalances as any[]).reduce(
      (sum, b) => sum + (b.allocated || 0) + (b.carriedForward || 0),
      0
    );
    const leaveUsed = (leaveBalances as any[]).reduce((sum, b) => sum + (b.used || 0), 0);
    const leaveUtilizationRate = leaveAllocated > 0 ? Math.round((leaveUsed / leaveAllocated) * 1000) / 10 : null;

    // Manager dashboard: task figures use the Tasks dashboard's own team and
    // definitions (taskDashboard.service getTeamTaskHeadline — overdue = open
    // and due before today, any date; completed = done in the last 30 days;
    // completion % = completed ÷ (completed + open)). The all-time counts
    // above stay for every other role.
    let taskStats: any = {
      total: taskTotalCount,
      completed: taskCompletedCount,
      overdue: taskOverdueCount,
      completionRate: taskTotalCount > 0 ? Math.round((taskCompletedCount / taskTotalCount) * 1000) / 10 : null,
    };
    if (callerRole === "manager") {
      const h = await getTeamTaskHeadline({ userId: Number(loggedInId), role: "manager", companyId: callerCompanyId }, 30);
      taskStats = {
        total: h.completed + h.pending,
        completed: h.completed,
        pending: h.pending,
        overdue: h.overdue,
        dueToday: h.dueToday,
        completionRate: h.completionRate,
        period: { from: h.range.from, to: h.range.to, days: h.range.days },
      };
    }

    const headcountByBranch = (headcountByBranchRaw as any[]).map((r) => ({
      branchId: r.branchId,
      count: Number(r.count),
    }));

    return {
      teamMemberCount: childIds.length,
      presentCount,
      pendingLeaveApprovalCount,
      pendingExpenseCount,
      meetingsThisWeekCount,
      completedQuotationCount,
      completedInvoiceCount,
      kpis: {
        attendanceRateLast7Days,
        punctualityRateLast30Days,
        taskStats,
        leaveUtilizationRate,
        headcountByBranch,
      },
    };
  }
};

export const getDashboardSummary = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const data = await buildDashboardSummary(req.userData as JwtPayload);
    res.status(200).json({
      success: true,
      message: "Dashboard summary fetched successfully",
      data,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const getTopPerformers = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = userData.userId;
    const limit = Number(req.query.limit) || 5;

    // Company-scoped team — the leaderboard otherwise mixed in employees of
    // another company the caller also administers.
    // PERF: Fast variant — see getDashboardSummary for why (batches each
    // hierarchy level into one query instead of one round trip per user).
    // This endpoint is called from the dashboard alongside 4-5 others, so
    // its per-user latency compounds directly into perceived dashboard load time.
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const childIds = await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId);

    if (childIds.length === 0) {
      res.status(200).json({
        success: true,
        message: "Top performers fetched successfully",
        data: [],
      });
      return;
    }

    const [users, taskRows, meetingRows] = await Promise.all([
      User.findAll({
        where: { id: { [Op.in]: childIds } },
        attributes: ["id", "firstName", "lastName", "email", "phone", "role"],
      }),
      // Tasks completed on/before their dueDate
      Task.findAll({
        where: {
          [Op.and]: [
            { assignedTo: { [Op.in]: childIds } },
            { status: { [Op.in]: ["completed", "done"] } },
            { dueDate: { [Op.ne]: null } },
            // Compare calendar dates only — dueDate is stored at midnight, so a
            // same-day completion later in the day must still count as on time.
            Sequelize.where(fn("DATE", col("updatedAt")), Op.lte, fn("DATE", col("dueDate"))),
          ],
        } as any,
        attributes: ["assignedTo", [fn("COUNT", col("id")), "count"]],
        group: ["assignedTo"],
        raw: true,
      }) as unknown as { assignedTo: number; count: string }[],
      // Meetings that were completed/closed out
      Meeting.findAll({
        where: {
          userId: { [Op.in]: childIds },
          status: { [Op.in]: ["completed", "out"] },
        },
        attributes: ["userId", [fn("COUNT", col("id")), "count"]],
        group: ["userId"],
        raw: true,
      }) as unknown as { userId: number; count: string }[],
    ]);

    const taskCountMap = new Map<number, number>();
    taskRows.forEach((r) => taskCountMap.set(Number(r.assignedTo), Number(r.count)));

    const meetingCountMap = new Map<number, number>();
    meetingRows.forEach((r) => meetingCountMap.set(Number(r.userId), Number(r.count)));

    const performers = users.map((u: any) => {
      const tasksCompletedOnTime = taskCountMap.get(u.id) || 0;
      const meetingsDone = meetingCountMap.get(u.id) || 0;
      return {
        id: u.id,
        firstName: u.firstName,
        lastName: u.lastName,
        email: u.email,
        phone: u.phone,
        role: u.role,
        tasksCompletedOnTime,
        meetingsDone,
        score: tasksCompletedOnTime + meetingsDone,
      };
    });

    performers.sort((a, b) => b.score - a.score);

    res.status(200).json({
      success: true,
      message: "Top performers fetched successfully",
      data: performers.slice(0, limit),
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// ============================================================
// Monthly Revenue — replaces UserDashboard.jsx's MOCK_MONTHLY_REVENUE.
//
// Revenue per month = SUM of Invoices.invoice->>'totalValue' (the invoice's
// real grand total, stored inside the JSON `invoice` blob column — same
// field getInvoice's list already reads as `inv.invoice.totalValue`) for
// non-cancelled/deleted invoices created that month, scoped to the
// caller's own company-scoped team (same getCompanyScopedChildUserIdsFast
// convention as getDashboardSummary/getTopPerformers above).
//
// Deliberately NOT split into "Revenue vs Collections" the way the old
// mock data was: every invoice status this app actually has is
// draft/sent/accepted/imported/rejected/cancelled/deleted — there is no
// "paid" status anywhere in the schema (the mock's "collections" line, and
// both dashboards' now-removed `status === "paid"` filters, were checking
// a value that can never be true against real data). Rather than invent a
// second, guessed definition of "collected", this reports the one number
// the data actually supports.
// ============================================================
// ============================================================
// Admin dashboard money cards (admin role only, the caller's active company).
// The old cards summed whatever the "recent 5" lists returned. These are the
// real totals, using the existing rules:
//   orders    the Sales Target rule (salesTarget.service COUNTED_ORDER_STATUSES):
//             draft / imported / sent / accepted count; cancelled / rejected /
//             deleted don't. Amount = quotation.totalValue (before GST).
//             A Tally re-import of the same document (same guid) counts once.
//   invoices  final = isFinalized, not cancelled / rejected / deleted.
//             Draft = not finalized, status draft / sent (shown separately,
//             never counted as revenue).
//   payments  SalesVera stores no payment records, so collected is null.
// ============================================================
export const getAdminSalesSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const companyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    if (!companyId) { badRequest(res, "No active company"); return; }
    const one = async (sql: string) =>
      ((await sequelize.query(sql, { replacements: { companyId }, type: QueryTypes.SELECT })) as any[])[0] || {};
    const [orders, finals, drafts] = await Promise.all([
      one(`SELECT COUNT(*)::int AS count, COALESCE(SUM(v), 0)::float AS total FROM (
             SELECT DISTINCT ON (COALESCE(NULLIF(q."guid", ''), 'id:' || q."id"))
                    COALESCE(NULLIF(q."quotation"->>'totalValue', '')::numeric, 0) AS v
             FROM "quotations" q
             WHERE q."companyId" = :companyId AND q."status" IN ('draft', 'imported', 'sent', 'accepted')
             ORDER BY COALESCE(NULLIF(q."guid", ''), 'id:' || q."id"), q."id"
           ) d`),
      one(`SELECT COUNT(*)::int AS count, COALESCE(SUM(COALESCE(NULLIF(i."invoice"->>'totalValue', '')::numeric, 0)), 0)::float AS total
           FROM "invoices" i
           WHERE i."companyId" = :companyId AND i."isFinalized" = true
             AND i."status" NOT IN ('cancelled', 'rejected', 'deleted')`),
      one(`SELECT COUNT(*)::int AS count, COALESCE(SUM(COALESCE(NULLIF(i."invoice"->>'totalValue', '')::numeric, 0)), 0)::float AS total
           FROM "invoices" i
           WHERE i."companyId" = :companyId AND COALESCE(i."isFinalized", false) = false
             AND i."status" IN ('draft', 'sent')`),
    ]);
    createSuccess(res, "Admin sales summary fetched", {
      orders: { count: orders.count ?? 0, total: orders.total ?? 0 },
      finalInvoices: { count: finals.count ?? 0, total: finals.total ?? 0 },
      draftInvoices: { count: drafts.count ?? 0, total: drafts.total ?? 0 },
      collected: null,
    });
  } catch (error) {
    badRequest(res, error instanceof Error ? error.message : "Something went wrong");
  }
};

export const getMonthlyRevenue = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    const loggedInId = Number(userData.userId);
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    const months = Math.min(Number(req.query.months) || 6, 12);

    const childIds = await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId);
    const scopedIds = Array.from(new Set([loggedInId, ...childIds]));

    const startDate = new Date();
    startDate.setDate(1);
    startDate.setMonth(startDate.getMonth() - (months - 1));
    startDate.setHours(0, 0, 0, 0);

    // ?finalOnly=1 (admin dashboard): final invoices only, by the IST month they
    // were finalized. Without it the response is exactly as before.
    const finalOnly = String(req.query.finalOnly || "") === "1";
    const where: any = finalOnly
      ? {
          userId: { [Op.in]: scopedIds },
          isFinalized: true,
          status: { [Op.notIn]: ["cancelled", "deleted", "rejected"] },
          [Op.and]: [literal(`COALESCE("finalizedAt", "createdAt") >= '${startDate.toISOString()}'`)],
        }
      : {
          userId: { [Op.in]: scopedIds },
          status: { [Op.notIn]: ["cancelled", "deleted"] },
          createdAt: { [Op.gte]: startDate },
        };
    const monthExpr = finalOnly
      ? literal(`to_char(COALESCE("finalizedAt", "createdAt") AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')`)
      : fn("to_char", col("createdAt"), "YYYY-MM");
    if (callerCompanyId) {
      where.companyId = { [Op.or]: [callerCompanyId, null] };
    }

    const rows: any[] = await Invoices.findAll({
      where,
      attributes: [
        [monthExpr, "month"],
        [fn("SUM", literal(`CAST("invoice"->>'totalValue' AS DOUBLE PRECISION)`)), "revenue"],
        ...(finalOnly ? [[fn("COUNT", col("id")), "count"] as any] : []),
      ],
      group: [monthExpr as any],
      raw: true,
    });

    const revenueByMonth = new Map<string, number>();
    rows.forEach((r: any) => revenueByMonth.set(r.month, Number(r.revenue) || 0));
    const countByMonth = new Map<string, number>();
    rows.forEach((r: any) => countByMonth.set(r.month, Number(r.count) || 0));

    // Fill every month in the window, even ones with zero invoices — a real
    // empty month must show as 0, not silently disappear from the chart.
    const monthLabels = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const data = [];
    const cursor = new Date(startDate);
    for (let i = 0; i < months; i++) {
      const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}`;
      data.push({
        month: key,
        label: monthLabels[cursor.getMonth()],
        revenue: Math.round((revenueByMonth.get(key) ?? 0) * 100) / 100,
        ...(finalOnly ? { invoices: countByMonth.get(key) ?? 0 } : {}),
      });
      cursor.setMonth(cursor.getMonth() + 1);
    }

    createSuccess(res, "Monthly revenue fetched successfully", data);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// ============================================================
// Client Type Breakdown — replaces UserDashboard.jsx's MOCK_CLIENT_STAGES.
//
// The original mock modeled a CRM pipeline stage (Prospect/Qualified/
// Proposal/Negotiation/Won/Lost) — that concept does not exist anywhere in
// this schema (MeetingUser, the model actually backing "Client" — see
// createClient/getClient above — has no stage column, and nothing in the
// app ever sets one). Rather than add a new column that would start out
// meaningless (every row would default to the same value with no UI to
// ever change it), this reports customerType, a real column already set
// at client creation and already exposed on every client record.
// ============================================================
export const getClientTypeBreakdown = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    const loggedInId = Number(userData.userId);
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;

    const childIds = await getCompanyScopedChildUserIdsFast(loggedInId, callerCompanyId);
    const scopedIds = Array.from(new Set([loggedInId, ...childIds]));

    // customerType's DB column is "customer_type" (see MeetingUser model's
    // `field: "customer_type"`) — col() with a raw aggregate bypasses the
    // model's camelCase-attribute-to-snake_case-column mapping, so the
    // physical column name is needed here, not the JS attribute name.
    const rows: any[] = await MeetingUser.findAll({
      where: { userId: { [Op.in]: scopedIds } },
      attributes: [
        [fn("COALESCE", col("customer_type"), "unspecified"), "name"],
        [fn("COUNT", col("id")), "value"],
      ],
      group: [fn("COALESCE", col("customer_type"), "unspecified") as any],
      raw: true,
    });

    const data = rows.map((r: any) => ({ name: r.name, value: Number(r.value) || 0 }));
    createSuccess(res, "Client type breakdown fetched successfully", data);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

const fetchData = async (
  model: any,
  where: any,
  limit: number,
  offset: number,
  dateFilter?: any,
  dateField: string = "date"
) => {
  return await model.findAndCountAll({
    // FIX: dateFilter was accepted as a param but never applied to the query —
    // startDate/endDate/lastDays/today filters were silently ignored.
    where: dateFilter && Object.keys(dateFilter).length > 0
      ? { ...where, [dateField]: dateFilter }
      : where,
    limit,
    offset,
    order: [["createdAt", "DESC"]],
  });
};

// Attendance history for one employee, by id — paginated, optionally filtered
// by startDate/endDate, lastDays, or today (see getDateFilter).
// userAttendance has moved to src/modules/attendance/ — see
// attendance.controller.ts/service.ts/repository.ts.

export const userExpense = async (req: Request, res: Response) => {
  try {
    const { userId } = req.query;
    if (!userId) return badRequest(res, "UserId is required", 400);

    // FIX: previously trusted userId straight from the query string with no
    // ownership check — any caller with expense:view could pass any userId
    // and read another team's/company's expense history.
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;
    // Resolved for the caller's active company so a multi-company admin can't
    // read the other company's expense history after switching company.
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, callerCompanyId));
    const requestedUserId = Number(userId);
    if (requestedUserId !== loggedInId && !childIds.includes(requestedUserId)) {
      return forbidden(res, "You can only view expenses of your own team members");
    }

    const { page, limit, offset } = getPagination(req);
    const dateFilter = getDateFilter(req.query);

    // const user = await findUser(Number(userId));
    // if (!user) return badRequest(res, "User not found", 404);
    const { rows, count } = await fetchData(
      Expense,
      { userId: requestedUserId },
      limit,
      offset,
      dateFilter
    );

    createSuccess(res, "User expense fetched successfully", {
      // user,
      leave: rows,
      pagination: {
        totalRecords: count,
        totalPages: Math.ceil(count / limit),
        currentPage: page,
        limit,
      },
    });
  } catch (error) {
    badRequest(
      res,
      error instanceof Error ? error.message : "Something went wrong"
    );
  }
};

// userLeave has moved to src/modules/leave/ — see leave.controller.ts/
// service.ts/repository.ts.

export const createClient = async (
  req: Request,
  res: Response
): Promise<void> => {
  // Validation, the company-scoped duplicate check and the insert live in
  // modules/client/client.service.ts, shared with POST /api/create-client.
  // FIX: the duplicate check used to be global (one company's client
  // blocked every other company's) and racy (two simultaneous requests
  // could both pass it) — see createClient there.
  try {
    const client = await ClientService.createClient(ClientController.actorOf(req), req.body);
    createSuccess(res, "Client created successfully", client);
  } catch (error) {
    badRequest(
      res,
      error instanceof Error ? error.message : "Something went wrong",
      error instanceof ServiceError ? error.meta ?? {} : {}
    );
  }
};

// AttendanceBook has moved to src/modules/attendance/ — see
// attendance.controller.ts/service.ts/repository.ts. (Fixed a pre-existing
// double-response bug while moving: the empty-childIds case called
// badRequest() and then fell through to the full query/response anyway —
// same pattern already applied to ownLeave/GetExpense.)

export const assignMeeting = async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId, meetingId, scheduledTime } = req.body || {};
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;
    const role = userData?.role;

    // Validate required fields
    if (!userId || !meetingId || !scheduledTime) {
      badRequest(res, "userId, meetingId and scheduledTime are required");
      return
    }

    // Check meeting exists
    const meeting = await Meeting.findOne({ where: { id: meetingId } });

    if (!meeting) {
      badRequest(res, "Meeting not found");
      return
    }

    // FIX: previously neither the meeting's company nor the assignee's team
    // membership were checked — a caller could supply a meetingId belonging
    // to another company and/or an arbitrary userId, cross-linking data
    // across tenants.
    if (role !== "super_admin" && meeting.companyId !== userData?.companyId) {
      forbidden(res, "You can only assign meetings within your own company");
      return;
    }
    // ...and the team itself is resolved for the caller's active company, so a
    // multi-company admin/manager can't assign this company's meeting to an
    // employee who belongs to the other company they also administer.
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, callerCompanyId));
    if (Number(userId) !== loggedInId && !childIds.includes(Number(userId))) {
      forbidden(res, "You can only assign meetings to your own team members");
      return;
    }

    // If meeting is already assigned & scheduled time conflicts
    if (meeting.userId) {
      const existingTime = new Date(meeting.scheduledTime);
      const newTime = new Date(scheduledTime);

      if (existingTime.getTime() === newTime.getTime()) {
        badRequest(res, "This meeting is already scheduled at this time");
        return
      }
    }




    // Create new meeting entry (assign to employee)
    const assigned = await Meeting.create({
      userId,
      meetingUserId: meeting.meetingUserId,
      companyId: meeting.companyId,
      categoryId: meeting.categoryId,
      meetingPurpose: meeting.meetingPurpose,
      scheduledTime,
      status: "scheduled",
    });

    // Let the employee know (in-app + push). Not awaited.
    void notifyMeetingScheduled({
      meetingId: assigned.id,
      employeeId: Number(userId),
      schedulerId: Number(loggedInId),
      meetingUserId: meeting.meetingUserId,
      scheduledTime,
    });

    createSuccess(res, "Meeting scheduled successfully");
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return
  }
};

// ownLeave has moved to src/modules/leave/ — see leave.controller.ts/
// service.ts/repository.ts. (Fixed a pre-existing double-response bug while
// moving: the empty-list case called badRequest() and then fell through to
// createSuccess() anyway — now it returns after badRequest, same pattern
// already applied to GetExpense.)


export const addQuotation = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      quotationNumber,
      userId,
      clientName,
      clientEmail,
      clientPhone,
      totalAmount,
      validTill,
      notes
    } = req.body;

    // 1️⃣ Basic Validation
    if (!userId) {
      badRequest(res, "UserId is required");
    }

    if (!clientName) {
      badRequest(res, "Client name is required");
    }

    if (!totalAmount) {
      badRequest(res, "Total amount is required");
    }

    // 2️⃣ Duplicate quotation check
    // if (quotationNumber) {
    //   const existingQuotation = await Quotation.findOne({
    //     where: { quotationNumber }
    //   });

    //   if (existingQuotation) {
    //     badRequest(res, "Quotation number already exists");
    //   }
    // }

    // // 3️⃣ Auto Generate Quotation Number (if not provided)
    // let finalQuotationNumber = quotationNumber;

    // if (!finalQuotationNumber) {
    //   const count = await Quotation.count();
    //   finalQuotationNumber = `QT-${Date.now()}-${count + 1}`;
    // }

    // 4️⃣ Create quotation
    // const quotation = await Quotation.create({
    //   quotationNumber: finalQuotationNumber,
    //   userId,
    //   clientName,
    //   clientEmail,
    //   clientPhone,
    //   totalAmount,
    //   validTill,
    //   notes
    // });

    // 5️⃣ Success response
    // createSuccess(res, "Quotation created successfully", quotation);

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const addSubCategory = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;
    if (!loggedInId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    // FIX: discountedit was never read here, so "Disc Edit" switched on when
    // adding a sub-item was silently saved as off (editing saved it fine).
    const { sub_category_name, amount, tax,status,gstedit,totaledit,discountedit, CategoryId,gst,unit,hsnCode,baseUnit,secondaryUnit } = req.body;
    if (!sub_category_name?.trim()) {
      badRequest(res, "Sub category name is required");
      return;
    }
    if (!CategoryId) {
      badRequest(res, "CategoryId is required");
      return;
    }
    // Admin / owner only, and only into a category of their own inventory.
    await CatalogService.assertOwnCategory(catalogActor(req), CategoryId);
    const cleanName = sub_category_name.trim();
    const normalizedName = cleanName.replace(/\s+/g, "").toLowerCase();
    const existingSubCategory = await SubCategory.findOne({
      where: {
        [Op.and]: [
          Sequelize.where(
            Sequelize.fn("REPLACE", Sequelize.fn("LOWER", Sequelize.col("sub_category_name")), " ", ""),
            normalizedName
          ),
          { CategoryId: CategoryId },
          { adminId: loggedInId },
        ],
      },
    });
    if (existingSubCategory) {
      badRequest(res, "An item with this name already exists in this category");
      return;
    }
    // Optional inventory fields (modules/inventory) — absent for services and
    // for every caller that doesn't send them, which then behaves as before.
    const stockInput = InventoryService.parseStockInput(req.body);
    const itemType = parseItemType(req.body?.itemType);
    if (itemType === "service" && stockInput.trackStock) throw new ServiceError(SERVICE_NO_STOCK, 400, { code: "SERVICE_NO_STOCK" });
    // How often a service is billed (monthly / quarterly / half_yearly / yearly); refused for a product.
    const servicePeriod = servicePeriodToSave(itemType ?? null, parseServicePeriod(req.body?.servicePeriod));
    // Tally connected → Track stock can't be switched on from here.
    await InventoryService.assertStockSettingsEditable((userData as any)?.companyId, null, stockInput);
    const subCategory = await SubCategory.create({
      sub_category_name: cleanName,
      CategoryId,
      adminId: loggedInId,
      managerId: loggedInId,
      amount: amount ?? null,
      text: tax ?? null,
      status: status || "draft",
      gst:gst ?? null,
      unit:unit ?? null,
      hsnCode:hsnCode ?? null,
      baseUnit:baseUnit ?? null,
      secondaryUnit:secondaryUnit ?? null,
      // Not sent → Fixed (the columns are NOT NULL DEFAULT false; null was refused).
      gstedit:gstedit ?? false,
      totaledit:totaledit ?? false,
      discountedit:discountedit ?? false,
      ...(itemType ? { itemType } : {}),
      ...(servicePeriod ? { servicePeriod } : {}),
    });
    if (InventoryService.hasStockInput(stockInput)) {
      const actor = { userId: Number(loggedInId), role: String(userData?.role) };
      await sequelize.transaction((transaction) =>
        InventoryService.applyStockInput(Number(subCategory.id), stockInput, actor, transaction)
      );
      await subCategory.reload();
    }
    createSuccess(res, "Sub category created successfully", subCategory);
  } catch (error) {
    if (replyCatalogError(res, error)) return;
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const updateSubCategory = async (req: Request, res: Response) => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;

    if (!loggedInId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { id } = req.params;
    if (!id) {
      badRequest(res, "SubCategory id is required");
      return;
    }

    const { sub_category_name, amount, tax, CategoryId,status,baseUnit,secondaryUnit,discountedit,gstedit,totaledit,hsnCode} = req.body;

    // Admin / owner of this inventory only; another company's item → 404.
    const { item: existingSubCategory } = await CatalogService.assertOwnItem(catalogActor(req), id);
    // Moving it to another category: that one must be theirs too.
    if (CategoryId !== undefined && CategoryId !== null && CategoryId !== "" &&
        Number(CategoryId) !== Number(existingSubCategory.CategoryId)) {
      await CatalogService.assertOwnCategory(catalogActor(req), CategoryId);
    }

    const object: any = {};

    if (sub_category_name !== undefined) {
      object.sub_category_name = sub_category_name.trim();
    }

    if (amount !== undefined) {
      object.amount = amount;
    }

    // GST lives in two columns: "text" (what GET /getsubcategory returns as
    // tax and what proforma locks read first) and "gst" (what the export
    // reads first). Create and the bulk upload write both, so edit does too.
    if (tax !== undefined) {
      object.text = tax;
      object.gst = tax;
    }

    if (CategoryId !== undefined) {
      object.CategoryId = CategoryId;
    }
    if (status !== undefined) {
      object.status = status;
    }

    if (baseUnit !== undefined) {
      object.baseUnit = baseUnit;
    }

    if (secondaryUnit !== undefined) {
      object.secondaryUnit = secondaryUnit;
    }

    if( discountedit !== undefined){
      object.discountedit = discountedit;
    }
    if( gstedit !== undefined){
      object.gstedit = gstedit;
    }
    if( totaledit !== undefined){
      object.totaledit = totaledit;
    }
     
    if( hsnCode !== undefined){
      object.hsnCode = hsnCode;
    }
    // Product / service. A service can't track stock: checked against what
    // the item will be after this save (sent value, else the saved one).
    const itemType = parseItemType(req.body?.itemType);
    if (itemType) object.itemType = itemType;
    {
      const nextType = itemType ?? (existingSubCategory as any).itemType;
      const nextTrack = req.body?.trackStock !== undefined
        ? req.body.trackStock === true || req.body.trackStock === "true"
        : !!(existingSubCategory as any).trackStock;
      if (nextType === "service" && nextTrack) throw new ServiceError(SERVICE_NO_STOCK, 400, { code: "SERVICE_NO_STOCK" });
      // Billing period: only a service keeps one; switching to Product clears it.
      const periodToSave = servicePeriodToSave(nextType, parseServicePeriod(req.body?.servicePeriod), (existingSubCategory as any).servicePeriod);
      if (periodToSave !== undefined) object.servicePeriod = periodToSave;
    }

    object.managerId = loggedInId;

    // Duplicate check ONLY if name is being updated
    if (sub_category_name !== undefined) {
      const cleanName = sub_category_name.trim();
      const normalizedName = cleanName.replace(/\s+/g, "").toLowerCase();

      const duplicate = await SubCategory.findOne({
        where: {
          [Op.and]: [
            Sequelize.where(
              Sequelize.fn("REPLACE", Sequelize.fn("LOWER", Sequelize.col("sub_category_name")), " ", ""),
              normalizedName
            ),
            { CategoryId: CategoryId ?? existingSubCategory.CategoryId },
            { adminId: loggedInId },
            { id: { [Op.ne]: id } },
          ],
        },
      });

      if (duplicate) {
        badRequest(res, "An item with this name already exists in this category");
        return;
      }
    }

    // Inventory fields are only honoured for the inventory's owner (the same
    // admin whose categories this user sees) — everything else is unchanged.
    const stockInput = InventoryService.parseStockInput(req.body);
    const hasStockInput = InventoryService.hasStockInput(stockInput);
    if (hasStockInput) {
      const ownerId = await InventoryService.resolveInventoryOwnerId(Number(loggedInId), String(userData?.role));
      const parent: any = await Category.findByPk(existingSubCategory.CategoryId, { attributes: ["id", "adminId"] });
      const owned = Number(existingSubCategory.adminId) === ownerId || Number(parent?.adminId) === ownerId;
      if (userData?.role !== "super_admin" && !owned) {
        badRequest(res, "You can only change stock for your own inventory");
        return;
      }
      // Tally connected → Track stock settings are locked (other fields still save).
      await InventoryService.assertStockSettingsEditable((userData as any)?.companyId, existingSubCategory, stockInput);
    }

    // Update using instance (better approach)
    await existingSubCategory.update(object);

    if (hasStockInput) {
      const actor = { userId: Number(loggedInId), role: String(userData?.role) };
      await sequelize.transaction((transaction) =>
        InventoryService.applyStockInput(Number(existingSubCategory.id), stockInput, actor, transaction)
      );
      await existingSubCategory.reload();
    }

    createSuccess(
      res,
      "Sub category updated successfully",
      existingSubCategory
    );

  } catch (error) {
    if (replyCatalogError(res, error)) return;
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// DELETE /admin/deletesubcategory/:id — admin / owner of this inventory.
// 409 when anything uses the item (orders, proformas, leads, targets,
// meetings, incentive rules, stock sales) or when it comes from Tally.
export const deleteSubCategory = async (req: Request, res: Response) => {
  try {
    const { images, ...deleted } = await CatalogService.deleteItem(catalogActor(req), req.params?.id);
    await removeImageFiles(images);
    createSuccess(res, "Item deleted", deleted);
  } catch (error) {
    if (replyCatalogError(res, error)) return;
    const errorMessage = error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};



export const getSubCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params || {};

    if (!id) {
      badRequest(res, "Category id is required");
      return;
    }

    const where:any = {
      CategoryId: id,
    }

    if(req.query.status){
      where.status = req.query.status;
    }

    const subCategory = await SubCategory.findAll({
      where,
    });

    // 🔥 Transform "text" → "tax"
    const formattedData = subCategory.map((item: any) => {
      const obj = item.toJSON();

      return {
        ...obj,
        tax: obj.text,   // rename
        text: undefined, // remove old field
      };
    });

    createSuccess(
      res,
      "Sub category list fetched successfully",
      formattedData
    );

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const getQuotationPdfList = async (req: Request, res: Response) => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }


    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const offset = (page - 1) * limit;
    const { count, rows } = await Quotations.findAndCountAll({
      where: {
        // userId: userData.userId
        status: {
          [Op.notIn]: ["cancelled", "deleted"]
        }
      },
      include: [
        {
          model: User,
          as: "User",
          attributes: ["id", "firstName"],
          include: [
            {
              model: User,
              as: "creators",
              attributes: ["id", "firstName"],
              required: true, // ✅ IMPORTANT (INNER JOIN)
              where: {
                id: userData.userId, // ✅ MATCH HERE
              },
              through: {
                attributes: [], // optional (hide pivot)
              },
            },
          ],
        },
      ],
      // include: [
      //   {
      //     model: User,
      //     as: "User",
      //     attributes: ["id", "firstName"],
      //     include: [
      //       {
      //         model: User,
      //         as: "creators",
      //         attributes: ["id", "firstName"],
      //         include:[
      //           {
      //             model: User,
      //             as: "creators",
      //             attributes: ["id", "firstName"],
      //           }
      //         ]
      //       },
      //     ],
      //   },
      // ],
      order: [["createdAt", "DESC"]],
      limit: limit,
      offset: offset
    });
    createSuccess(res, "Quotation list fetched successfully", {
      total: count,
      page: page,
      totalPages: Math.ceil(count / limit),
      data: rows
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
}

export const downloadQuotationPdf = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    // ─── Fetch quotation record ────────────────────────────────────────────
    const quotation = await Quotations.findByPk(id);
    // FIX: any quotation (customer name/email/mobile/address) was readable
    // by id with no ownership check. Same visibility as the quotation list:
    // the caller's own and their team's. Reported exactly like a missing id.
    if (!quotation || !(await canAccessOwnedRecord(req.userData as JwtPayload, quotation.userId))) {
      badRequest(res, "Quotation not found");
      return;
    }

    const data: any = quotation.quotation;

    // ─── Shared calculations ───────────────────────────────────────────────
    const subtotal = (data.items ?? []).reduce((sum: number, item: any) => {
      return sum + Number(item.amount || 0);
    }, 0);
    const discount = Number(data.discount || 0);
    const taxableAmount = subtotal - discount;
    const gstAmount = (taxableAmount * Number(data.gstRate || 0)) / 100;
    const finalAmount = taxableAmount + gstAmount;

    // ─── ?mode=details → return JSON details ──────────────────────────────
    if (req.query.mode === "details") {
      createSuccess(res, "Quotation details fetched successfully", {
        id: quotation.id,
        userId: quotation.userId,
        companyId: quotation.companyId,
        status: quotation.status,
        createdAt: (quotation as any).createdAt,
        updatedAt: (quotation as any).updatedAt,
        quotation: {
          ...data,
          subtotal,
          discount,
          taxableAmount,
          gstAmount,
          finalAmount
        }
      });
      return;
    }

    // ─── Default → generate & stream PDF ──────────────────────────────────
    const toBase64 = (filePath: string): string => {
      try {
        if (fs.existsSync(filePath)) {
          const ext = filePath.split(".").pop()?.toLowerCase();
          const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
          const buf = fs.readFileSync(filePath);
          return `data:${mime};base64,${buf.toString("base64")}`;
        }
      } catch (_) { }
      return "";
    };

    const logo = toBase64(path.join(__dirname, "../../../uploads/images/logo.jpeg"));
    const signature = toBase64(path.join(__dirname, "../../../uploads/signature.png"));
    const stamp = toBase64(path.join(__dirname, "../../../uploads/stamp.png"));

    const filePath = path.join(__dirname, "../../ejs/preview.ejs");
    // Every top-level variable preview.ejs reads. EJS throws a ReferenceError
    // for any that the quotation JSON lacks — e.g. Tally-imported quotations
    // have no address/phone/gstin — which failed the whole PDF.
    const templateDefaults = {
      companyName: "", address: "", phone: "", email: "", gstin: "",
      quotationNumber: "", date: "", customerName: "", customerAddress: "",
      toName: "", toAddress: "", ownstate: "", clientState: "",
      billToName: "", billToAddress: "", billToState: "", billToCountry: "", billToPincode: "",
      shipToName: "", shipToAddress: "", shipToState: "", shipToCountry: "", shipToPincode: "",
      type: "", items: [], notes: "", gstRate: 0, cgst: 0, sgst: 0, igst: 0,
    };
    let html: string;
    try {
      html = await ejs.renderFile(filePath, {
        ...templateDefaults,
        ...data,
        items: Array.isArray(data.items) ? data.items : [],
        logo,
        signature,
        stamp,
        subtotal,
        discount,
        taxableAmount,
        gstAmount,
        finalAmount
      }) as string;
    } catch (templateError) {
      // Logged server-side only — the raw EJS error includes the server's
      // file path and template source, which must not reach the client.
      console.error(`Quotation ${id} PDF template render failed:`, templateError);
      badRequest(res, "Could not generate the PDF for this quotation");
      return;
    }

    const browser = await puppeteer.launch({
      args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });
    let pdfBuffer: Uint8Array;
    // Closed in finally — a failure while rendering used to leave the
    // headless Chromium process running.
    try {
      const page = await browser.newPage();
      await page.setContent(html as string, { waitUntil: "load" });
      pdfBuffer = await page.pdf({
        format: "a4",
        printBackground: true,
        margin: { top: "20mm", bottom: "20mm", left: "15mm", right: "15mm" }
      });
    } finally {
      await browser.close();
    }

    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename=quotation-${data.quotationNumber || id}.pdf`
    });
    res.send(Buffer.from(pdfBuffer));

  } catch (error) {
    // Generic message to the client; details (paths, Chromium errors) only in the server log.
    console.error("downloadQuotationPdf error:", error);
    badRequest(res, "Could not generate the PDF for this quotation");
  }
}





export const generateQuotationNumber = async (): Promise<string> => {
  const count = await Quotations.count();
  const serial = count + 1;
  return String(serial).padStart(10, '0');
};

export const addQuotationPdf = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const data = req.body;

    // ✅ Auto-generate serial 10-digit quotation number
    const quotationNumber = await generateQuotationNumber();

    // ✅ Helper: Convert image → base64
    const toBase64 = (filePath: string): string => {
      try {
        if (fs.existsSync(filePath)) {
          const ext = filePath.split(".").pop()?.toLowerCase();
          const mime =
            ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
          const buf = fs.readFileSync(filePath);
          return `data:${mime};base64,${buf.toString("base64")}`;
        }
      } catch (_) {}
      return "";
    };

    const logo = toBase64(
      path.join(__dirname, "../../../uploads/images/logo.jpeg")
    );
    const signature = toBase64(
      path.join(__dirname, "../../../uploads/signature.png")
    );
    const stamp = toBase64(
      path.join(__dirname, "../../../uploads/stamp.png")
    );

    // ✅ GST State
    const ownstate = String(data.ownstate || "").toLowerCase();
    const clientState = String(data.clientState || "").toLowerCase();

    // ✅ Item-level calculations (India GST compliant)
    const isService = String(data.type || '').toLowerCase() === 'service';

    // Step 1: Compute per-item values
    const itemCalcs = data.items.map((item: any) => {
      const qty        = Number(item.quantity || item.qty || 1);
      const rate       = Number(item.rate || 0);
      const discPct    = Number(item.discount || item.discountPercent || 0);
      const gstPct     = Number(item.gst || item.gstPercent || 0);
      // Services → rate is amount for one unit; Items → qty × rate
      const itemTotal  = isService ? rate : qty * rate;
      const discAmt    = (itemTotal * discPct) / 100;
      const taxable    = itemTotal - discAmt;
      const gstAmt     = (taxable * gstPct) / 100;
      return { itemTotal, discAmt, taxable, gstAmt };
    });

    // Step 2: Aggregate summary from item-level values
    const subtotal      = itemCalcs.reduce((s: number, i: any) => s + i.itemTotal, 0);
    const totalDiscount = itemCalcs.reduce((s: number, i: any) => s + i.discAmt, 0);
    const taxableAmount = subtotal - totalDiscount;
    const totalGST      = itemCalcs.reduce((s: number, i: any) => s + i.gstAmt, 0);
    const finalAmount   = taxableAmount + totalGST;

    // Step 3: CGST / SGST / IGST split
    const gstRate  = Number(data.gstRate || 0);
    let cgst = 0, sgst = 0, igst = 0;

    if (ownstate && clientState && ownstate === clientState) {
      // Intra-state → split equally
      cgst = totalGST / 2;
      sgst = totalGST / 2;
    } else {
      // Inter-state → IGST
      igst = totalGST;
    }

    // Alias for EJS template
    const discount = totalDiscount;

    // ✅ Render EJS
    const filePath = path.join(__dirname, "../../ejs/preview.ejs");

    const html = await ejs.renderFile(filePath, {
      ...data,
      quotationNumber,
      logo,
      signature,
      stamp,
      subtotal,
      discount,
      taxableAmount,
      gstRate,
      cgst,
      sgst,
      igst,
      totalGST,
      finalAmount
    });

    // ✅ Save to DB
    // await Quotations.create({
    //   userId: Number(userData?.userId),
    //   companyId: data.companyId || 0,
    //   quotation: { ...data, quotationNumber },
    //   status: "draft"
    // });

    // ✅ Puppeteer — generate PDF
    const browser = await puppeteer.launch({
      args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });

    const page = await browser.newPage();
    await page.setContent(html as string, { waitUntil: "load" });

    const pdfBuffer = await page.pdf({
      format: "a4",
      printBackground: true,
      margin: {
        top: "20mm",
        bottom: "20mm",
        left: "15mm",
        right: "15mm"
      }
    });

    await browser.close();

    // ✅ Save PDF to uploads/pdf/
    const pdfFileName = `quotation-${quotationNumber}.pdf`;
    const pdfDir      = path.join(__dirname, "../../../uploads/pdf");
    const pdfFilePath = path.join(pdfDir, pdfFileName);

    if (!fs.existsSync(pdfDir)) fs.mkdirSync(pdfDir, { recursive: true });
    fs.writeFileSync(pdfFilePath, pdfBuffer);

    // ✅ Build public download URL
    const baseUrl   = `${req.protocol}://${req.get("host")}`;
    const pdfUrl    = `/uploads/pdf/${pdfFileName}`;

    // ✅ Return JSON with download link
    res.status(200).json({
      success: true,
      message: "Quotation PDF generated successfully",
      data: {
        quotationNumber,
        pdfUrl,
        summary: {
          subtotal:      +subtotal.toFixed(2),
          discount:      +discount.toFixed(2),
          taxableAmount: +taxableAmount.toFixed(2),
          cgst:          +cgst.toFixed(2),
          sgst:          +sgst.toFixed(2),
          igst:          +igst.toFixed(2),
          totalGST:      +totalGST.toFixed(2),
          finalAmount:   +finalAmount.toFixed(2)
        }
      }
    });

  } catch (error) {
    res.status(400).json({ error: "Something went wrong" });
  }
};


export const getMeetingDistance = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    // Pagination params
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const userId = Number(req.query.userId)
    const offset = (page - 1) * limit;

    // FIX: previously trusted userId straight from the query string with no
    // ownership check — any caller could pass any userId and read another
    // team's/company's meeting-distance data.
    const loggedInId = Number(userData.userId);
    // Team resolved for the caller's active company — the plain hierarchy walk
    // still matched employees of another company the caller also administers.
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, callerCompanyId));
    if (userId !== loggedInId && !childIds.includes(userId)) {
      forbidden(res, "You can only view meeting distances of your own team members");
      return;
    }

    // Date filters
    const { startDate, endDate } = req.query;

    const whereCondition: any = {
      userId: userId,
    };

    // Apply date filter if provided
    // FIX: was `new Date(startDate)`/`new Date(endDate)` — see
    // getISTDayBoundary; UTC-midnight start plus an un-widened end date
    // silently truncated the range's last day.
    if (startDate && endDate) {
      whereCondition.createdAt = {
        [Op.between]: [
          getISTDayBoundary(startDate as string, "start"),
          getISTDayBoundary(endDate as string, "end"),
        ],
      };
    }

    const { count, rows } = await Meeting.findAndCountAll({
      where: whereCondition,
      limit,
      offset,
      order: [["createdAt", "DESC"]],
    });

    createSuccess(res, "Meeting distances fetched successfully", {
      totalRecords: count,
      totalPages: Math.ceil(count / limit),
      currentPage: page,
      meetings: rows,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const getFuelExpense = async (req: Request, res: Response) => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const userId = Number(req.query.userId);

    // FIX: previously trusted userId straight from the query string with no
    // ownership check — any caller could pass any userId and read another
    // team's/company's fuel-expense data.
    const loggedInId = Number(userData.userId);
    // Team resolved for the caller's active company — see getMeetingDistance.
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const childIds = await dropFellowAdmins(loggedInId, await getCompanyScopedChildUserIds(loggedInId, callerCompanyId));
    if (userId !== loggedInId && !childIds.includes(userId)) {
      forbidden(res, "You can only view fuel expenses of your own team members");
      return;
    }

    const { startDate, endDate } = req.query;

    const whereCondition: any = {
      userId: userId,
    };

    // FIX: was `new Date(startDate)`/`new Date(endDate)` — see
    // getISTDayBoundary; UTC-midnight start plus an un-widened end date
    // silently truncated the range's last day.
    if (startDate && endDate) {
      whereCondition.createdAt = {
        [Op.between]: [
          getISTDayBoundary(startDate as string, "start"),
          getISTDayBoundary(endDate as string, "end"),
        ],
      };
    }

    const data = await Meeting.findAll({
  where: whereCondition,
  attributes: [
    [fn("DATE", col("createdAt")), "date"],
    [fn("COUNT", col("id")), "totalRecords"],
    [
      fn(
        "COALESCE",
        fn("SUM", cast(col("legDistance"), "DOUBLE PRECISION")),
        0
      ),
      "totalDistance",
    ],
  ],
  group: [fn("DATE", col("createdAt"))],
  order: [[fn("DATE", col("createdAt")), "DESC"]],
});

    createSuccess(res, "Grouped fuel expense by date", data);

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};



// addCompany/getCompany/getCompanyById/updateCompany/assignCompanyManager/
// removeCompanyManager/getCompanyManagers/getMyCompanies/switchCompany/
// deleteCompany/getOwnCompany have moved to src/modules/company/ — see
// company.controller.ts/service.ts/repository.ts. Routes are mounted from
// server.ts, same URL paths as before. (Dropped a leftover debug console.log
// of the full userData object in addCompany while moving.)

// Branch CRUD (addBranch/updateBranch/getBranch/getBranchById) has moved to
// src/modules/branch/ — see branch.controller.ts/service.ts/repository.ts.
// Routes are mounted from server.ts, same URL paths as before.














// validateShiftItem/buildShiftCreateAttrs/addShift have moved to
// src/modules/shift/ — see shift.controller.ts/service.ts/repository.ts.
// Routes are mounted from server.ts, same URL paths as before.
// (assignEmployeeShift below stays here — cross-domain concern, not shift-only.)

// ============================================================
// PATCH /admin/assign-employee-shift
// Assign (or clear) an employee's shift/department/branch — there was
// previously no way to do this at all; the attendance engine needs it to
// resolve "this employee's assigned shift" instead of a hardcoded default.
// Body: { employeeId, shiftId?, departmentId?, branchId? } (null clears)
// ============================================================
export const assignEmployeeShift = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = userData?.userId;

    if (!userData || !loggedInId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { employeeId, shiftId, departmentId, branchId } = req.body || {};
    if (!employeeId || isNaN(Number(employeeId))) {
      badRequest(res, "Valid employeeId is required");
      return;
    }

    // Resolved once here (also reused by the shift/department/branch company
    // checks further down) so the team membership gate below is answered for
    // the company the caller is CURRENTLY acting in — the plain hierarchy walk
    // let a multi-company admin/manager reassign the other company's employees.
    const callerCompanyId = userData.companyId ? Number(userData.companyId) : null;

    const childIds = await dropFellowAdmins(Number(loggedInId), await getCompanyScopedChildUserIds(Number(loggedInId), callerCompanyId));
    if (Number(employeeId) !== Number(loggedInId) && !childIds.includes(Number(employeeId))) {
      forbidden(res, "You can only assign shifts to your own team members");
      return;
    }

    const employee = await User.findByPk(Number(employeeId));
    if (!employee) {
      badRequest(res, "Employee not found");
      return;
    }

    // FIX: previously only checked that the shift/department *existed*
    // anywhere in the system, and branchId wasn't validated at all — a
    // caller could assign an employee a shift/branch/department belonging
    // to a completely different company, silently applying that other
    // company's geofence/working-hours config to this employee's attendance.
    // Every reference must belong to the caller's own resolved company
    // (callerCompanyId is resolved above, before the team membership check).

    if (shiftId !== undefined && shiftId !== null) {
      const shift = await Shift.findByPk(Number(shiftId));
      if (!shift || (callerCompanyId && Number((shift as any).companyId) !== callerCompanyId)) {
        badRequest(res, "Shift not found");
        return;
      }
    }
    if (departmentId !== undefined && departmentId !== null) {
      const department = await Department.findByPk(Number(departmentId));
      if (!department || (callerCompanyId && Number((department as any).companyId) !== callerCompanyId)) {
        badRequest(res, "Department not found");
        return;
      }
    }
    if (branchId !== undefined && branchId !== null) {
      const branch = await Branch.findByPk(Number(branchId));
      if (!branch || (callerCompanyId && Number((branch as any).companyId) !== callerCompanyId)) {
        badRequest(res, "Branch not found");
        return;
      }
    }

    const updates: any = {};
    if (shiftId !== undefined) updates.shiftId = shiftId === null ? null : Number(shiftId);
    if (departmentId !== undefined) updates.departmentId = departmentId === null ? null : Number(departmentId);
    if (branchId !== undefined) updates.branchId = branchId === null ? null : Number(branchId);

    await employee.update(updates);

    createSuccess(res, "Employee shift assignment updated", {
      id: employee.getDataValue("id"),
      shiftId: employee.getDataValue("shiftId" as any),
      departmentId: employee.getDataValue("departmentId" as any),
      branchId: employee.getDataValue("branchId" as any),
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// updateShift/getShift/getShiftById have moved to src/modules/shift/ — see
// shift.controller.ts/service.ts/repository.ts. Routes are mounted from
// server.ts, same URL paths as before.


// Department CRUD (addDepartment/updateDepartment/getDepartment/
// getDepartmentById) has moved to src/modules/department/ — see
// department.controller.ts/service.ts/repository.ts. Routes are mounted
// from server.ts, same URL paths as before.


// Holiday CRUD (addHoliday/updateHoliday/getHoliday/getHolidayById) has
// moved to src/modules/holiday/ — see holiday.controller.ts/service.ts/
// repository.ts. Routes are mounted from server.ts, same URL paths as
// before, so nothing outside this file changed.



/** GET /admin/salesorder/sales-people — the sale order form's "Sales person" choices (empty for employees). */
export const getSalesPeopleForOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const data = await listSalesPeople(req.userData as JwtPayload);
    res.status(200).json({ success: true, message: "Sales people", data });
  } catch (error) {
    if (error instanceof ServiceError) {
      badRequest(res, error.message, error.meta ?? {});
      return;
    }
    console.error("Sales people error:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
};

export const addQuotation2 = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    // ✅ Auth validation
    if (!userData || !userData.userId) {
       badRequest(res, "Unauthorized request");
       return
    }

    const data = req.body;

    // ✅ Required field validation
    if (!data.customerName) {
       badRequest(res, "Customer name is required");
       return
    }

    // if (!data.referenceNumber) {
    //    badRequest(res, "Reference number is required");
    //    return
    // }

    if (!data.items || !Array.isArray(data.items) || data.items.length === 0) {
       badRequest(res, "Items are required");
       return
    }

    // ✅ Validate each item
    for (const item of data.items) {
      if (!item.itemName || !item.quantity || !item.rate) {
         badRequest(res, "Invalid item data");
         return
      }
    }

    // ✅ Duplicate check (IMPORTANT)
    // const existing = await Quotations.findOne({
    //   where: {
    //     userId: Number(userData.userId),
    //     referenceNumber: data.referenceNumber
    //   }
    // });

    // if (existing) {
    //    badRequest(res, "Quotation already exists with this reference number");
    //    return
    // }

    // Who the sale counts for (target + incentives). Default: the creator.
    // Admin / owner / manager may give it to someone in their scope.
    const salesPersonId = await resolveSalesPerson(userData, data.salesPersonId);

    const quotationNumber = await generateQuotationNumber();

    // ✅ Create quotation
    // Same transaction as its stock effect: an order created straight as
    // "accepted" deducts stock exactly as accepting it later would
    // (modules/inventory); drafts — what the web form sends — never do.
    const actor = { userId: Number(userData.userId), role: String(userData.role) };
    const quotation = await sequelize.transaction(async (transaction) => {
      const created = await Quotations.create({
        userId: salesPersonId,
        quotationNumber: quotationNumber,
        companyId: data.companyId || 0,
        customerName: data.customerName,
        referenceNumber: data.referenceNumber,
        // Created for someone else: the document keeps who entered it.
        quotation: salesPersonId === Number(userData.userId) ? data : { ...data, salesPersonId, enteredById: Number(userData.userId) },
        status: data.status || "draft",
        isConsumed: false,
        guid: data.guid || null,
        alterid: data.alterid || null,
        gstNumber: data.gstNumber || null,
      }, { transaction });
      await InventoryService.applySaleOrderStock(created, null, created.status, actor, transaction);
      return created;
    });

    res.status(201).json({
      success: true,
      message: "Quotation added successfully",
      data: quotation
    });

  } catch (error) {
    if (error instanceof ServiceError) {
      badRequest(res, error.message, error.meta ?? {});
      return;
    }
    console.error("Add Quotation Error:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error"
    });
  }
};



export const getQuotationPdfList2 = async (req: Request, res: Response) => {
  try {
    const userData = req.userData as JwtPayload;
    // console.log("User data in getQuotationPdfList2:", userData);
    if (!userData || !userData.userId) {
      return badRequest(res, "Unauthorized request");
    }
    // ✅ Pagination
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    // ✅ Filters
    const status = String(req.query.status || "").toLowerCase();
    const companyName = String(req.query.companyName || "").toLowerCase();

    // ✅ Validate status
    // "not_cancelled": every order that still counts (same statuses as the
    // Sales Target rule and the admin dashboard's Sales Orders card).
    const allowedStatus = ["draft", "accepted", "rejected", "cancelled", "sent", "imported", "not_cancelled"];
    if (status && !allowedStatus.includes(status)) {
      return badRequest(res, "Invalid status value");
    }

    let teamUserIds: any[] = [userData.userId]; 
    let currentParentIds: any[] = [userData.userId];
    while (currentParentIds.length > 0) {
      // Find all users created by the current batch of parents
      const subUsers = await User.findAll({
        where: { id: { [Op.in]: currentParentIds } },
        include: [{
          model: User,
          as: "createdUsers", // 👈 "createdUsers" finds CHILDREN (not creators/parents)
          attributes: ["id"]
        }]
      });

      let nextLevelParentIds: any[] = [];
      subUsers.forEach((u: any) => {
        const children = (u as any).createdUsers || [];
        children.forEach((child: any) => {
          // If we haven't seen this user yet, add them to the team and search their children next
          if (!teamUserIds.includes(child.id)) {
            teamUserIds.push(child.id);
            nextLevelParentIds.push(child.id);
          }
        });
      });

      // Move to the next generation
      currentParentIds = nextLevelParentIds;
    }
    // ✅ Base where condition for Quotations
    // We now filter by all IDs discovered in the hierarchy (Self + all Descendants)
    console.log("Team user IDs for getQuotationPdfList2:", teamUserIds);
    // Cancelled orders stay in the list (shown with a "Cancelled" badge and
    // filterable) so a cancel is visible; only deleted ones are hidden.
    let whereCondition: any = {
      userId: { [Op.in]: teamUserIds },
      status: {
        [Op.notIn]: ["deleted"]
      }
    };
    // const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    // if (callerCompanyId) {
    //   whereCondition.companyId = { [Op.or]: [callerCompanyId, null] };
    // }
    // // ✅ Status filter
    if (status === "not_cancelled") {
      whereCondition.status = { [Op.in]: ["draft", "imported", "sent", "accepted"] };
    } else if (status) {
      whereCondition.status = status;
    }

    // ✅ Company name filter (PostgreSQL JSON)
if (companyName) {
  whereCondition[Op.and] = [
    literal(
      `LOWER("quotation"->'quotation'->>'companyName') = '${companyName.toLowerCase().replace(/'/g, "''")}'`
    ),
  ];
}

    // Search box (Sales Order page): order number, reference, customer,
    // bill-to or company name, partial and case-insensitive. Older rows keep
    // the details one level deeper (quotation.quotation), so both are checked.
    const search = String(req.query.search || "").trim().slice(0, 100);
    if (search) {
      const like = sequelize.escape(`%${search.replace(/[\\%_]/g, (m) => "\\" + m)}%`);
      const fields = [
        `"quotationNumber"`, `"referenceNumber"`, `"customerName"`,
        `("quotation"->>'companyName')`, `("quotation"->>'billToName')`, `("quotation"->>'customerName')`,
        `("quotation"->'quotation'->>'companyName')`, `("quotation"->'quotation'->>'billToName')`, `("quotation"->'quotation'->>'customerName')`,
      ];
      const searchSql = literal(`(${fields.map((x) => `${x} ILIKE ${like}`).join(" OR ")})`);
      whereCondition[Op.and] = [...(whereCondition[Op.and] || []), searchSql];
    }

// console.log("Where condition for getQuotationPdfList2:", JSON.stringify(whereCondition, null, 2));


    // ✅ Query
    const { count, rows } = await Quotations.findAndCountAll({
      where: whereCondition,
      // Newest first — the sale order list and the dashboards' "Recent Sales
      // Orders" both expect the latest at the top. id breaks createdAt ties.
      order: [["createdAt", "DESC"], ["id", "DESC"]],
      limit,
      offset,
    });

  const updatedRows = rows.map((item: any, rowIndex: number) => {
      const data = item.toJSON();
      const { quotation, ...rest } = data;

      const finalQuotation = quotation?.quotation || quotation;

      // ✅ Add index inside items
      if (finalQuotation?.items && Array.isArray(finalQuotation.items)) {
        finalQuotation.items = finalQuotation.items.map(
          (itm: any, itemIndex: number) => ({
            index: itemIndex + 1, // item index
            ...itm,
          })
        );
      }

      return {
        ...rest,
        rowIndex: offset + rowIndex + 1, // pagination-aware index
        quotation: finalQuotation,
      };
    });

    return createSuccess(res, "Quotation list fetched successfully", {
      total: count,
      page,
      totalPages: Math.ceil(count / limit),
      data: updatedRows,
    });

  } catch (error) {
    console.error("API Error:", error);

    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";

    return badRequest(res, errorMessage);
  }
};


export const updateQuotation = async(req:Request,res:Response):Promise<void>=>{
  try{
    const {id} = req.params;
    const {status} = req.body||{};


    if(!id){
      badRequest(res, "Quotation id is required");
      return;
    }
    // The status change and its inventory effect (accepting deducts stock,
    // leaving "accepted" puts it back — modules/inventory) commit together
    // or not at all; the order row is locked so a double click can't
    // deduct twice.
    const userData = req.userData as JwtPayload;
    const actor = { userId: Number(userData?.userId), role: String(userData?.role) };
    const found = await sequelize.transaction(async (transaction) => {
      const quotationData = await Quotations.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
      if(!quotationData) return false;
      await InventoryService.assertCanChangeSaleOrder(actor, Number((quotationData as any).userId));
      const previousStatus = quotationData.status;
      // A manual cancel is refused for a Tally-connected company (cancel it
      // in Tally instead) — see modules/saleOrder/saleOrderCancel.service.ts.
      if (status === "cancelled" && previousStatus !== "cancelled" && req.body?.guid === undefined) {
        await assertCancelAllowedForCompany(orderCompanyOf(quotationData) ?? (userData as any)?.companyId);
      }
      quotationData.status = status;
      quotationData.TallyAPISync = true
      await InventoryService.applySaleOrderStock(quotationData, previousStatus, status, actor, transaction);
      await quotationData.save({ transaction });
      return true;
    });
    if(!found){
      badRequest(res, "Quotation not found");
      return;
    }
    createSuccess(res, "Quotation updated successfully");
  }catch(error){
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    if (error instanceof ServiceError && error.status === 403) {
      forbidden(res, errorMessage);
      return;
    }
    badRequest(res, errorMessage, error instanceof ServiceError ? error.meta ?? {} : {});
  }
};


// addLeave/getLeave/getLeaveById/updateLeave (CompanyLeave leave-type
// policy CRUD) have moved to src/modules/leave/ — see leave.controller.ts/
// service.ts/repository.ts. Routes are mounted from server.ts, same URL
// paths as before.


// addCompanyBank has moved to src/modules/company/ — see
// company.controller.ts/service.ts/repository.ts.



// GET /admin/getMyClients (manager only) — only the clients currently owned
// by (assigned to) the logged-in manager, i.e. meeting_users.user_id = token
// userId. Query: page, limit, search (name/companyName/email/mobile/city),
// customerType, city, state.
export const getMyClients = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const userId = Number(userData?.userId);

    if (!userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { page = 1, limit = 10, search, customerType, city, state, sort, dir } = req.query as any;

    const pageNumber = Math.max(1, Math.floor(Number(page)) || 1);
    const pageLimit = Math.min(Math.max(1, Math.floor(Number(limit)) || 10), 100);
    const offset = (pageNumber - 1) * pageLimit;

    const whereCondition: any = { userId };

    if (customerType) whereCondition.customerType = String(customerType).trim();
    if (city) whereCondition.city = { [Op.iLike]: String(city).trim() };
    if (state) whereCondition.state = { [Op.iLike]: String(state).trim() };

    const searchText = String(search ?? "").trim();
    if (searchText) {
      const searchTerm = { [Op.iLike]: `%${searchText}%` };
      whereCondition[Op.or] = [
        { name: searchTerm },
        { companyName: searchTerm },
        { email: searchTerm },
        { mobile: searchTerm },
        { city: searchTerm },
      ];
    }

    const { rows, count } = await MeetingUser.findAndCountAll({
      where: whereCondition,
      attributes: [
        "id", "name", "email", "mobile", "companyName", "customerType",
        "city", "state", "country", "pincode", "address", "gstNumber",
        "userId", "createdAt",
        // Read-only visit figures, counted the same way as the client's
        // details page (every meeting with this client).
        [literal(`(SELECT COUNT(*)::int FROM meetings m WHERE m.meeting_user_id = "MeetingUser"."id")`), "meetingCount"],
        [literal(`(SELECT MAX(m.meeting_time_in) FROM meetings m WHERE m.meeting_user_id = "MeetingUser"."id")`), "lastVisitAt"],
      ],
      // Optional sort (default unchanged: newest added first).
      order: (() => {
        const d = String(dir).toLowerCase() === "asc" ? "ASC" : "DESC";
        if (sort === "lastVisit") return [[literal(`"lastVisitAt" ${d} NULLS LAST`)], ["id", "DESC"]] as any;
        if (sort === "meetings") return [[literal(`"meetingCount" ${d}`)], ["id", "DESC"]] as any;
        if (sort === "added") return [["createdAt", d], ["id", d]] as any;
        return [["createdAt", "DESC"], ["id", "DESC"]];
      })(),
      limit: pageLimit,
      offset,
    });

    res.status(200).json({
      success: true,
      data: rows,
      pagination: {
        page: pageNumber,
        limit: pageLimit,
        totalRecords: count,
        totalPages: Math.ceil(count / pageLimit),
      },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// The client pickers (sale order / invoice) call GET /get-client on every
// search, and the company-scoped team lookup is the slow part (~0.7 s of
// sequential queries against the remote DB). A team changes rarely, so it is
// reused for a minute per caller + company.
const CLIENT_TEAM_TTL_MS = 60 * 1000;
const clientTeamCache = new Map<string, { ids: number[]; expires: number }>();

const getClientTeamIds = async (userId: number, companyId: number | null): Promise<number[]> => {
  const key = `${userId}:${companyId ?? ""}`;
  const hit = clientTeamCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.ids;
  const ids = [userId, ...(await getCompanyScopedChildUserIdsFast(userId, companyId))];
  if (clientTeamCache.size > 1000) clientTeamCache.clear();
  clientTeamCache.set(key, { ids, expires: Date.now() + CLIENT_TEAM_TTL_MS });
  return ids;
};

export const getClient = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    // ✅ Auth validation
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { status } = req.query;
    const search = String(req.query.search ?? "").trim();

    // ✅ Pagination (limit capped so a picker can't pull the whole table)
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
    const offset = (page - 1) * limit;

    // ✅ Caller + their whole team. FIX: was an unscoped walk of everyone the
    // caller ever created, so an owner/multi-company admin saw every
    // company's clients regardless of the company they were acting in —
    // now the same company-scoped team getClientDetails already uses.
    // ?mine=1 — only clients the caller added themselves (the manager's
    // client picker on sale orders / proforma invoices). Admins keep the
    // whole team's clients.
    const mineOnly = String(req.query.mine ?? "") === "1" || String(req.query.mine ?? "") === "true";
    const teamUserIds: number[] = mineOnly
      ? [Number(userData.userId)]
      : await getClientTeamIds(
          Number(userData.userId),
          userData.companyId ? Number(userData.companyId) : null
        );

    // ✅ Where condition
    const obj: any = {
      userId: { [Op.in]: teamUserIds },
    };

    if (status) {
      obj.status = status;
    }

    if (search) {
      // FIX: was a case-sensitive LIKE ("amit" missed "Amit", "AMIT" found
      // nothing). Case-insensitive now; %, _ and \ typed by the user are
      // matched literally instead of acting as wildcards.
      const searchValue = `%${search.replace(/[\\%_]/g, "\\$&")}%`;

      // Phone typed with spaces / "+91" ("+91 98100 10411") → digits only.
      const digits = search.replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");

      obj[Op.or] = [
        { name: { [Op.iLike]: searchValue } },
        { email: { [Op.iLike]: searchValue } },
        { mobile: { [Op.iLike]: searchValue } },
        ...(digits.length >= 3 && digits !== search ? [{ mobile: { [Op.iLike]: `%${digits}%` } }] : []),
        { companyName: { [Op.iLike]: searchValue } },
        { city: { [Op.iLike]: searchValue } },
        { state: { [Op.iLike]: searchValue } },
      ];
    }

    // ✅ Fetch data
    const { count, rows } = await MeetingUser.findAndCountAll({
      where: obj,
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    });

    // ✅ Response (UNCHANGED)
    createSuccess(res, "user list fetched successfully", {
      total: count,
      currentPage: page,
      totalPages: Math.ceil(count / limit),
      data: rows,
    });

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// FIX: any client (contact details, GST/PAN) was readable by id with no
// ownership check. Same visibility as the client list (getClient): the
// caller's own clients and their company-scoped team's — including a client
// someone on the team has met, even if another user created it. A client
// that was revoked/reassigned/transferred away from the caller no longer
// opens through the caller's own past meetings with it (Client Assignment,
// modules/client) — otherwise revoking would only hide it from the list.
const canViewClient = async (userData: JwtPayload, client: any): Promise<boolean> => {
  if (userData.role === "super_admin") return true;
  const callerId = Number(userData.userId);
  const clientId = Number(client.id);
  const teamIds = await getCompanyScopedChildUserIdsFast(
    callerId,
    userData.companyId ? Number(userData.companyId) : null
  );
  const visibleUserIds = [callerId, ...teamIds];
  if (visibleUserIds.includes(Number(client.userId))) return true;

  const meetingUserIds = (await ClientService.wasMovedAwayFrom(clientId, callerId))
    ? teamIds
    : visibleUserIds;
  if (meetingUserIds.length === 0) return false;
  return !!(await Meeting.findOne({
    where: { meetingUserId: clientId, userId: { [Op.in]: meetingUserIds } },
    attributes: ["id"],
  }));
};

export const updateClient = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { id } = req.params || {};

    if (!id) {
      badRequest(res, "Client ID is required");
      return;
    }

    const client = await MeetingUser.findOne({
      where: {
        id: Number(id),
        // userId: Number(userData.userId),
      },
    });

    if (!client) {
      badRequest(res, "Client not found");
      return;
    }
    // FIX: any logged-in user could change any client's status — in any
    // company — just by knowing its id. Same visibility as getClientDetails.
    if (!(await canViewClient(userData, client))) {
      res.status(403).json({ success: false, message: "You do not have access to this client" });
      return;
    }
    client.status = req.body.status;
    await client.save();

    if (!client) {
      badRequest(res, "Client not found");
      return;
    }
    createSuccess(res, "Client fetched successfully", client);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const getClientDetails = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { id } = req.params;
    const clientId = Number(id);

    if (!clientId || Number.isNaN(clientId)) {
      badRequest(res, "A valid client id is required");
      return;
    }

    const client = await MeetingUser.findByPk(clientId);
    if (!client) {
      badRequest(res, "Client not found");
      return;
    }

    if (!(await canViewClient(userData, client))) {
      res.status(403).json({ success: false, message: "You do not have access to this client" });
      return;
    }

    // 1. User meetings attended with this client
    const userMeetings = await Meeting.findAll({
      where: { meetingUserId: clientId },
      attributes: [
        "id", "userId", "companyId", "meetingUserId",
        "status", "meetingPurpose", "categoryId", "subCategoryId",
        "scheduledTime", "meetingTimeIn", "meetingTimeOut",
        "latitude_in", "longitude_in", "latitude_out", "longitude_out",
        "totalDistance", "legDistance", "pincode", "createdAt",
        "meetingInPhoto", "meetingOutPhoto",
      ],
      include: [
        {
          model: User,
          attributes: ["id", "firstName", "lastName", "email", "phone", "role"],
          required: false,
        },
        {
          model: MeetingCompany,
          attributes: ["id", "companyName", "personName", "mobileNumber", "companyEmail", "customerType", "address", "city", "state", "pincode", "remarks", "gstNumber"],
          required: false,
        },
        {
          model: MeetingImage,
          attributes: ["id", "image", "meetingId", "meetingUserId"],
          required: false,
        },
      ],
      order: [["meetingTimeIn", "DESC"], ["createdAt", "DESC"]],
    });

    // 2. Company meetings for this client
    const companyMeetings = await MeetingCompany.findAll({
      where: { meetingUserId: clientId },
      order: [["createdAt", "DESC"]],
    });

    // 3. Meeting images for this client
    const meetingIds = userMeetings.map((m: any) => m.id);
    const rawImages = await MeetingImage.findAll({
      where: {
        [Op.or]: [
          { meetingUserId: clientId },
          ...(meetingIds.length > 0 ? [{ meetingId: { [Op.in]: meetingIds } }] : []),
        ],
      },
      order: [["id", "DESC"]],
    });

    // Deduplicate images
    const seen = new Set();
    const meetingImages: any[] = [];
    for (const img of rawImages) {
      const key = (img as any).image || (img as any).id;
      if (!seen.has(key)) {
        seen.add(key);
        meetingImages.push(img);
      }
    }

    createSuccess(res, "Client details fetched successfully", {
      client,
      userMeetings,
      companyMeetings,
      meetingImages,
      stats: {
        totalMeetings: userMeetings.length,
        // A checked-out meeting is stored as "out" ("completed" kept for old rows).
        completedMeetings: userMeetings.filter((m: any) => m.status === "out" || m.status === "completed").length,
        pendingMeetings: userMeetings.filter((m: any) => m.status === "pending" || m.status === "scheduled").length,
        totalCompanyMeetings: companyMeetings.length,
        totalImages: meetingImages.length,
      }
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const CategoryStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { id } = req.params || {};

    if (!id) {
      badRequest(res, "Category ID is required");
      return;
    }

    const category = await Category.findOne({
      where: {
        id: Number(id),
      },
    });

    if (!category) {
      badRequest(res, "Category not found");
      return;
    }
    category.status = req.body.status;
    await category.save();

    createSuccess(res, "Category updated successfully", category);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const SubCategoryStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { id } = req.params || {};

    if (!id) {
      badRequest(res, "Sub Category ID is required");
      return;
    }

    const subCategory = await SubCategory.findOne({
      where: {
        id: Number(id),
      },
    });

    if (!subCategory) {
      badRequest(res, "Sub Category not found");
      return;
    }
    subCategory.status = req.body.status;
    await subCategory.save();

    createSuccess(res, "Sub Category updated successfully", subCategory);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const addInvoice = async (
  req: Request,
  res: Response
): Promise<void> => {
  const transaction = await sequelize.transaction();

  try {
    const userData = req.userData as JwtPayload;

    // FIX: none of the validation failures below returned after replying —
    // execution carried on into the (already rolled-back) transaction, then
    // the catch tried to roll back and reply a second time ("headers
    // already sent"). Each now stops right after its 400.
    // 🔒 Auth validation
    if (!userData?.userId) {
      await transaction.rollback();
      badRequest(res, "Unauthorized request");
      return;
    }

    const data = req.body || {};

    // 🔍 Basic validation
    if (!data.customerName) {
      await transaction.rollback();
      badRequest(res, "Customer name is required");
      return;
    }

    if (!Array.isArray(data.items) || data.items.length === 0) {
      await transaction.rollback();
      badRequest(res, "Items are required");
      return;
    }

    // 🔍 Item validation
    for (const item of data.items) {
      if (!item.itemName || !item.quantity || !item.rate) {
        await transaction.rollback();
        badRequest(
          res,
          "Each item must have itemName, quantity, and rate"
        );
        return;
      }

      if (!item.index) {
        await transaction.rollback();
        badRequest(res, "Item index is required");
        return;
      }

      if (Number(item.quantity) <= 0) {
        await transaction.rollback();
        badRequest(res, "Item quantity must be greater than 0");
        return;
      }
    }

    const {
      tallyInvoiceNumber = "web",
      customerName,
      quotationId,
      status,
      QuotationNumber,
      QuotationDate,
      date,
      guid,
      alterid,
      gstNumber,
      ...restData
    } = data;

    let quotationRecord: any = null;

    // =========================================
    // 🔁 QUOTATION HANDLING (FIXED LOGIC)
    // =========================================
    if (quotationId) {
      quotationRecord = await Quotations.findOne({
        where: { id: Number(quotationId) },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      // FIX: any quotation id was accepted here, so a caller could consume
      // (and invoice against) another team's or company's quotation. Same
      // visibility rule as the quotation list/PDF download; reported
      // exactly like a missing id.
      if (!quotationRecord || !(await canAccessOwnedRecord(userData, quotationRecord.userId))) {
        throw new Error("Quotation not found");
      }

      if (quotationRecord.isConsumed) {
        throw new Error("Quotation already fully consumed");
      }

      const quotationData = quotationRecord.quotation;

      if (!Array.isArray(quotationData?.items)) {
        throw new Error("Invalid quotation items");
      }

      // 🧠 Filter only valid (remaining) invoice items
      const validInvoiceItems = data.items.filter((invItem: any) => {
        const qItem = quotationData.items.find(
          (q: any) => String(q.index) === String(invItem.index)
        );

        if (!qItem) return false;

        const remaining =
          Number(qItem.quantity) - Number(qItem.consumedQuantity || 0);

        return remaining > 0;
      });

      if (validInvoiceItems.length === 0) {
        throw new Error("All selected items are already fully consumed");
      }

      // 🧠 Update quotation items
      const updatedItems = quotationData.items.map((qItem: any) => {
        const invItem = validInvoiceItems.find(
          (i: any) => String(i.index) === String(qItem.index)
        );

        const baseQuantity = Number(qItem.quantity) || 0;
        const alreadyConsumed = Number(qItem.consumedQuantity) || 0;

        // 🟢 Skip fully consumed
        if (alreadyConsumed >= baseQuantity) {
          return {
            ...qItem,
            consumedQuantity: alreadyConsumed,
            remainingQuantity: 0,
          };
        }

        // 🟡 No new invoice item → keep same
        if (!invItem) {
          return {
            ...qItem,
            consumedQuantity: alreadyConsumed,
            remainingQuantity: baseQuantity - alreadyConsumed,
          };
        }

        const newConsume = Number(invItem.quantity) || 0;

        const available = baseQuantity - alreadyConsumed;

        // 🔴 Prevent over-consumption
        // FIX: this check was commented out — invoicing more than the
        // quoted quantity drove remainingQuantity negative, so the
        // quotation never reached isConsumed and the same quotation could
        // be turned into sale orders again and again.
        if (newConsume > available) {
          throw new Error(
            `Only ${available} quantity left for ${qItem.itemName}`
          );
        }

        const totalConsumed = alreadyConsumed + newConsume;

        return {
          ...qItem,
          consumedQuantity: totalConsumed,
          remainingQuantity: baseQuantity - totalConsumed,
        };
      });

      // ✅ Check if fully consumed
      const isQuotationConsumed =
        updatedItems.length > 0 &&
        updatedItems.every(
          (item: any) => Number(item.remainingQuantity) === 0
        );

      // 💾 Save
      quotationRecord.set("quotation", {
        ...quotationData,
        items: updatedItems,
      });

      quotationRecord.set("isConsumed", isQuotationConsumed);
      quotationRecord.changed("quotation", true);

      await quotationRecord.save({ transaction });

      // 👉 Replace original items with valid ones only
      data.items = validInvoiceItems;
    }

    // =========================================
    // 🧾 CREATE INVOICE
    // =========================================
    // FIX: the number came from the browser — Date.now() (e.g.
    // 1789039194463), a date+random string, or nothing at all (stored as
    // "web"). This web endpoint now always issues the company's next
    // PI/<FY>/<nnnn> number, inside this same transaction so it can't be
    // duplicated or skipped. Any client-sent tallyInvoiceNumber is ignored
    // here; Tally's own sync uses /api/addinvoice, which keeps Tally's
    // voucher numbers.
    void tallyInvoiceNumber;

    // Item "Allow changes when billing" locks (GST / price / discount). An
    // invoice made from a sale order carries that order's lines as-is, so
    // only directly-entered proformas are checked.
    if (!quotationId) {
      await InventoryService.assertProformaItemLocks(data.items, transaction);
    }

    const companyIdForInvoice = Number(userData.companyId) || 0;
    const proformaInvoiceNumber = await allocateProformaInvoiceNumber(companyIdForInvoice, transaction);

    const invoicePayload = {
      userId: userData.userId,
      companyId: userData.companyId || 0,
      invoiceNumber: proformaInvoiceNumber,
      customerName,
      quotationId: quotationId || null,
      status: status || "draft",
      quotationNumber: QuotationNumber || null,
      quotationDate: QuotationDate ? new Date(QuotationDate) : null,
      invoiceDate: date ? new Date(date) : null,
      invoice: restData,
      items: data.items,
      guid: guid || null,
      alterid: alterid || null,
      gstNumber: data.gstNumber || null
    };

    const invoiceData = await Invoices.create(invoicePayload, {
      transaction,
    });

    // Items set to take stock on proforma invoices (stockDeductOn =
    // 'proforma_invoice') — same transaction, so a stock error rolls back
    // the whole invoice.
    await InventoryService.applyProformaStock(
      invoiceData,
      null,
      invoiceData.status,
      { userId: Number(userData.userId), role: String((userData as any).role) },
      transaction
    );

    // ✅ Commit
    await transaction.commit();

    createSuccess(res, "Invoice added successfully", invoiceData);
  } catch (error) {
    await transaction.rollback();

    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";

    badRequest(res, errorMessage);
    return
  }
};


// export const addInvoice = async (
//   req: Request,
//   res: Response
// ): Promise<void> => {
//   const transaction = await sequelize.transaction();

//   try {
//     const userData = req.userData as JwtPayload;

//     // 🔒 Auth validation
//     if (!userData?.userId) {
//       await transaction.rollback();
//       badRequest(res, "Unauthorized request");
//       return;
//     }

//     const data = req.body;

//     // 🔍 Basic validation
//     if (!data.customerName) {
//       await transaction.rollback();
//       badRequest(res, "Customer name is required");
//       return;
//     }

//     if (!Array.isArray(data.items) || data.items.length === 0) {
//       await transaction.rollback();
//       badRequest(res, "Items are required");
//       return;
//     }

//     // 🔍 Item validation
//     for (const item of data.items) {
//       if (!item.itemName || !item.quantity || !item.rate) {
//         await transaction.rollback();
//         badRequest(
//           res,
//           "Each item must have itemName, quantity, and rate"
//         );
//         return;
//       }

//       if (!item.index) {
//         await transaction.rollback();
//         badRequest(res, "Item index is required for quotation mapping");
//         return;
//       }

//       if (Number(item.quantity) <= 0) {
//         await transaction.rollback();
//         badRequest(res, "Item quantity must be greater than 0");
//         return;
//       }
//     }

//     // 🧩 Extract fields
//     const {
//       tallyInvoiceNumber = "web",
//       customerName,
//       quotationId,
//       status,
//       QuotationNumber,
//       QuotationDate,
//       date,
//       ...restData
//     } = data;

//     let quotationRecord: any = null;

//     // ============================
//     // 🔁 HANDLE QUOTATION UPDATE
//     // ============================
//     if (quotationId) {
//       quotationRecord = await Quotations.findOne({
//         where: { id: Number(quotationId) },
//         transaction,
//         lock: transaction.LOCK.UPDATE, // 🔒 prevent race condition
//       });

//       if (!quotationRecord) {
//         throw new Error("Quotation not found");
//       }

//       // 🚫 Prevent invoicing if already consumed
//       if (quotationRecord.isConsumed) {
//         throw new Error("Quotation already fully consumed");
//       }

//       const quotationData = quotationRecord.quotation;

//       if (!quotationData?.items || !Array.isArray(quotationData.items)) {
//         throw new Error("Invalid quotation items");
//       }

//       // 🧠 Update quantities
//       const updatedItems = quotationData.items.map((qItem: any) => {
//         const invItem = data.items.find(
//           (i: any) => String(i.index) === String(qItem.index)
//         );

//         const baseQuantity = Number(qItem.quantity);
//         const alreadyConsumed = Number(qItem.consumedQuantity || 0);

//         // If no invoice item → just recalc remaining
//         if (!invItem) {
//           const remaining = baseQuantity - alreadyConsumed;

//           return {
//             ...qItem,
//             consumedQuantity: alreadyConsumed,
//             remainingQuantity: remaining,
//           };
//         }

//         const newConsume = Number(invItem.quantity);
//         const totalConsumed = alreadyConsumed + newConsume;

//         if (totalConsumed > baseQuantity) {
//           throw new Error(
//             `Invoice quantity exceeds quotation for item: ${qItem.itemName}`
//           );
//         }

//         const remaining = baseQuantity - totalConsumed;

//         return {
//           ...qItem,
//           consumedQuantity: totalConsumed,
//           remainingQuantity: remaining,
//         };
//       });

//       // ✅ Check if all items fully consumed
//       const isQuotationConsumed =
//         updatedItems.length > 0 &&
//         updatedItems.every(
//           (item: any) => Number(item.remainingQuantity) === 0
//         );

//       // ✅ Save quotation JSON + flag
//       quotationRecord.set("quotation", {
//         ...quotationData,
//         items: updatedItems,
//       });

//       quotationRecord.set("isConsumed", isQuotationConsumed);

//       quotationRecord.changed("quotation", true);

//       await quotationRecord.save({ transaction });
//     }

//     // ============================
//     // 🧾 CREATE INVOICE
//     // ============================
//     const invoicePayload = {
//       userId: userData.userId,
//       companyId: userData.companyId || 0,
//       invoiceNumber: tallyInvoiceNumber,
//       customerName,
//       quotationId: quotationId || null,
//       status: status || "draft",
//       quotationNumber: QuotationNumber || null,
//       quotationDate: QuotationDate ? new Date(QuotationDate) : null,
//       invoiceDate: date ? new Date(date) : null,
//       invoice: restData,
//       items: data.items,
//     };

//     const invoiceData = await Invoices.create(invoicePayload, {
//       transaction,
//     });

//     // ✅ Commit transaction
//     await transaction.commit();

//     createSuccess(res, "Invoice added successfully", invoiceData);
//   } catch (error) {
//     await transaction.rollback();

//     const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";

//     badRequest(res, errorMessage);
//   }
// };
export const getInvoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;




    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const {
      page = "1",
      limit = "10",
      search = "",
      companyName,
      city,
      state,
      status,
    } = req.query;

    const pageNumber = Number(page);
    const pageSize = Math.min(Number(limit), 50);
    const offset = (pageNumber - 1) * pageSize;

    // ✅ Recursive team users
    let teamUserIds: any[] = [userData.userId];
    let currentParentIds: any[] = [userData.userId];

    while (currentParentIds.length > 0) {
      const subUsers = await User.findAll({
        where: { id: { [Op.in]: currentParentIds } },
        include: [
          {
            model: User,
            as: "createdUsers",
            attributes: ["id"],
          },
        ],
      });

      let nextLevelParentIds: any[] = [];

      subUsers.forEach((u: any) => {
        const children = u.createdUsers || [];

        children.forEach((child: any) => {
          if (!teamUserIds.includes(child.id)) {
            teamUserIds.push(child.id);
            nextLevelParentIds.push(child.id);
          }
        });
      });

      currentParentIds = nextLevelParentIds;
    }

    

    // Drafts are gated separately via proformainvoice:view — a user with only
    // invoice:view should not see draft-status invoices in the list.
    const canViewDraft = await userHasPermission(
      Number(userData.userId),
      (userData as any).role,
      "proformainvoice",
      "view"
    );

    // ✅ FIX: Use ONLY ONE whereCondition
    let whereCondition: any = {
      userId: { [Op.in]: teamUserIds },
      status: {
        [Op.notIn]: canViewDraft ? ["cancelled", "deleted"] : ["cancelled", "deleted", "draft"]
      }
    };

    // Company isolation — see the matching comment in getQuotationPdfList2.
    // The hierarchy walk above is company-blind, so also scope by the
    // invoice's own companyId. Fails OPEN on NULL so legacy/Tally-synced
    // rows that predate companyId being stamped are never hidden; only
    // rows positively belonging to a DIFFERENT company are excluded.
    const callerCompanyIdForInvoice = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    if (callerCompanyIdForInvoice) {
      whereCondition.companyId = { [Op.or]: [callerCompanyIdForInvoice, null] };
    }


    
    // 🔍 Global search — the pages promise "#, client, or company". The old
    // companyName/city/state columns don't exist on invoices (every search
    // failed with a 400), so match the number, the customer, and the
    // bill-to name / company stored in the invoice JSON.
    if (search) {
      // %, _ and \ typed by the user are matched literally, not as wildcards.
      const raw = String(search).trim().replace(/\s+/g, " ");
      if (raw) {
        const term = `%${raw.replace(/[\\%_]/g, "\\$&")}%`;
        const inJson = (key: string) =>
          Sequelize.where(literal(`("Invoice"."invoice"->>'${key}')`), { [Op.iLike]: term });
        whereCondition[Op.or] = [
          { invoiceNumber: { [Op.iLike]: term } },
          { customerName: { [Op.iLike]: term } },
          inJson("billToName"),
          inJson("companyName"),
        ];
      }
    }

    // 🎯 Filters
    if (companyName) {
      whereCondition.companyName = {
        [Op.like]: `%${companyName}%`,
      };
    }

    if (city) {
      whereCondition.city = {
        [Op.like]: `%${city}%`,
      };
    }

    if (state) {
      whereCondition.state = {
        [Op.like]: `%${state}%`,
      };
    }

  if (status) {
    let statusArray: string[];

    if (Array.isArray(status)) {
      // case: ?status[]=draft&status[]=sent
      statusArray = status.map((s) => String(s));
    } else if (typeof status === "string") {
      // case: ?status=draft,sent
      statusArray = status.split(",").map((s) => s.trim());
    } else {
      // Handle the case where it might be a ParsedQs object or other type
      statusArray = [String(status)];
    }

    // Without proformainvoice:view, drop "draft" from an explicit status filter too.
    if (!canViewDraft) {
      statusArray = statusArray.filter((s) => s !== "draft");
    }

    whereCondition.status = {
      [Op.in]: statusArray,
    };
  }

    // Invoice page: ?finalized=true lists only proformas finalized via
    // /finalizeinvoice/:id. A finalized row is a real invoice now, so the
    // draft gate above doesn't apply to it — only cancelled/deleted are hidden.
    if (String(req.query.finalized ?? "").toLowerCase() === "true") {
      whereCondition.isFinalized = true;
      if (!status) {
        whereCondition.status = { [Op.notIn]: ["cancelled", "deleted"] };
      }
    }

    // ✅ Query
    const { rows, count } = await Invoices.findAndCountAll({
      where: whereCondition,
      limit: pageSize,
      offset: offset,
      // Newest first; id breaks createdAt ties (e.g. a Tally import batch).
      order: [["createdAt", "DESC"], ["id", "DESC"]],
    });

    // ✅ DO NOT CHANGE RESPONSE STRUCTURE
    createSuccess(res, "Invoice list fetched successfully", {
      totalItems: count,
      currentPage: pageNumber,
      totalPages: Math.ceil(count / pageSize),
      pageSize,
      data: rows,
    });

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const updateInvoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;



    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { id } = req.params || {};

    if (!id) {
      badRequest(res, "Invoice ID is required");
      return;
    }

    const invoice = await Invoices.findOne({
      where: {
        id: Number(id),
        // userId: Number(userData.userId),
      },
    });

    if (!invoice) {
      badRequest(res, "Invoice not found");
      return;
    }
    // Status change also gives back / takes proforma stock (items with
    // stockDeductOn = 'proforma_invoice'); both happen in one transaction.
    const previousStatus = invoice.status;
    await sequelize.transaction(async (transaction) => {
      invoice.status = req.body.status;
      invoice.TallyAPISync = true
      await invoice.save({ transaction });
      await InventoryService.applyProformaStock(
        invoice,
        previousStatus,
        invoice.status,
        { userId: Number(userData.userId), role: String((userData as any).role) },
        transaction
      );
    });

    createSuccess(res, "Invoice updated successfully", invoice);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// Finalize a proforma invoice so it shows on the Invoice page
// (getinvoice?finalized=true). Only flips isFinalized — status and every
// other field stay as they are, so the proforma page keeps showing it.
// Permission: checkInvoiceUpdatePermission (draft → proformainvoice:update).
export const finalizeInvoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const id = Number(req.params?.id);
    if (!Number.isInteger(id) || id <= 0) {
      badRequest(res, "Invoice ID is required");
      return;
    }

    const invoice = await Invoices.findOne({ where: { id } });
    if (!invoice) {
      badRequest(res, "Invoice not found");
      return;
    }

    // Same company isolation as getInvoice: NULL-company legacy rows pass,
    // rows belonging to a different company don't.
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    if ((userData as any).role !== "super_admin" && callerCompanyId && invoice.companyId != null && Number(invoice.companyId) !== callerCompanyId) {
      res.status(403).json({ success: false, message: "You can't finalize another company's invoice" });
      return;
    }

    if (["cancelled", "deleted"].includes(String(invoice.status))) {
      badRequest(res, `A ${invoice.status} invoice can't be finalized`);
      return;
    }

    if (invoice.isFinalized) {
      createSuccess(res, "Invoice is already finalized", invoice);
      return;
    }

    invoice.isFinalized = true;
    invoice.finalizedAt = new Date();
    invoice.finalizedBy = Number(userData.userId);
    await invoice.save();

    createSuccess(res, "Invoice finalized successfully", invoice);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


// export const getRecordSale = async (req: Request, res: Response): Promise<void> => {
//   try {
//     const userData = req.userData as JwtPayload;

//     if (!userData?.userId) {
//       badRequest(res, "Unauthorized request");
//       return;
//     }

//     const {
//       page = "1",
//       limit = "10",
//       search = "",
//       companyName,
//       city,
//       state,
//       status,
//     } = req.query as any;

//     // ✅ Safe pagination parsing
//     const pageNumber = Math.max(Number(page) || 1, 1);
//     const pageSize = Math.min(Number(limit) || 10, 50);
//     const offset = (pageNumber - 1) * pageSize;

//     /** --------------------------
//      * 🔁 Get Team Users (Recursive)
//      * -------------------------- */
//     let teamUserIds: number[] = [userData.userId];
//     let currentParentIds: number[] = [userData.userId];

//     while (currentParentIds.length > 0) {
//       const subUsers = await User.findAll({
//         where: { id: { [Op.in]: currentParentIds } },
//         include: [
//           {
//             model: User,
//             as: "createdUsers",
//             attributes: ["id"],
//           },
//         ],
//       });

//       let nextLevelParentIds: number[] = [];

//       subUsers.forEach((u: any) => {
//         const children = u.createdUsers || [];

//         children.forEach((child: any) => {
//           if (!teamUserIds.includes(child.id)) {
//             teamUserIds.push(child.id);
//             nextLevelParentIds.push(child.id);
//           }
//         });
//       });

//       currentParentIds = nextLevelParentIds;
//     }

//     /** --------------------------
//      * 🔍 Filters
//      * -------------------------- */
//     const whereCondition: any = {
//       userId: { [Op.in]: teamUserIds },
//     };

//     // Global search
//     if (search) {
//       whereCondition[Op.or] = [
//         { companyName: { [Op.like]: `%${search}%` } },
//         { city: { [Op.like]: `%${search}%` } },
//         { state: { [Op.like]: `%${search}%` } },
//       ];
//     }

//     if (companyName) {
//       whereCondition.companyName = { [Op.like]: `%${companyName}%` };
//     }

//     if (city) {
//       whereCondition.city = { [Op.like]: `%${city}%` };
//     }

//     if (state) {
//       whereCondition.state = { [Op.like]: `%${state}%` };
//     }

//     if (status) {
//       whereCondition.status = status;
//     }

//     /** --------------------------
//      * 📦 Fetch Data
//      * -------------------------- */
//     const { count, rows } = await RecordSales.findAndCountAll({
//       where: whereCondition,
//       order: [["createdAt", "DESC"]], // ✅ latest first
//       limit: pageSize,                // ✅ fixed
//       offset,
//     });

//     /** --------------------------
//      * 🧠 Transform Data
//      * -------------------------- */
//     const updatedRows = rows.map((item: any, rowIndex: number) => {
//       const data = item.toJSON();
//       const { quotation, ...rest } = data;

//       const finalQuotation = quotation?.quotation || quotation;

//       if (finalQuotation?.items && Array.isArray(finalQuotation.items)) {
//         finalQuotation.items = finalQuotation.items.map(
//           (itm: any, itemIndex: number) => ({
//             index: itemIndex + 1,
//             ...itm,
//           })
//         );
//       }

//       return {
//         ...rest,
//         rowIndex: offset + rowIndex + 1,
//         quotation: finalQuotation,
//       };
//     });

//     /** --------------------------
//      * ✅ Response
//      * -------------------------- */
//     createSuccess(res, "Invoice list fetched successfully", {
//       totalItems: count,
//       currentPage: pageNumber,
//       totalPages: Math.ceil(count / pageSize),
//       pageSize,
//       data: updatedRows, // ✅ FIXED (was rows)
//     });

//   } catch (error) {
//     const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";
//     badRequest(res, errorMessage);
//   }
// };
export const getRecordSale = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData?.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const {
      page = "1",
      limit = "10",
      search = "",
      companyName,
      city,
      state,
      status,
      startDate,   // ✅ added
      endDate,     // ✅ added
    } = req.query as any;

    // ✅ Safe pagination parsing
    const pageNumber = Math.max(Number(page) || 1, 1);
    const pageSize = Math.min(Number(limit) || 10, 50);
    const offset = (pageNumber - 1) * pageSize;

    /** --------------------------
     * 🔁 Get Team Users (Recursive)
     * -------------------------- */
    let teamUserIds: number[] = [userData.userId];
    let currentParentIds: number[] = [userData.userId];

    while (currentParentIds.length > 0) {
      const subUsers = await User.findAll({
        where: { id: { [Op.in]: currentParentIds } },
        include: [
          {
            model: User,
            as: "createdUsers",
            attributes: ["id"],
          },
        ],
      });

      let nextLevelParentIds: number[] = [];

      subUsers.forEach((u: any) => {
        const children = u.createdUsers || [];

        children.forEach((child: any) => {
          if (!teamUserIds.includes(child.id)) {
            teamUserIds.push(child.id);
            nextLevelParentIds.push(child.id);
          }
        });
      });

      currentParentIds = nextLevelParentIds;
    }

    /** --------------------------
     * 🔍 Filters
     * -------------------------- */
    const whereCondition: any = {
      userId: { [Op.in]: teamUserIds },
    };

    // 🔍 Global search
    if (search) {
      whereCondition[Op.or] = [
        { companyName: { [Op.like]: `%${search}%` } },
        { city: { [Op.like]: `%${search}%` } },
        { state: { [Op.like]: `%${search}%` } },
      ];
    }

    if (companyName) {
      whereCondition.companyName = { [Op.like]: `%${companyName}%` };
    }

    if (city) {
      whereCondition.city = { [Op.like]: `%${city}%` };
    }

    if (state) {
      whereCondition.state = { [Op.like]: `%${state}%` };
    }

    // ✅ Status filter
    if (status) {
      whereCondition.paymentReceived = status;
    }

    // ✅ Date filter (createdAt)
    // FIX: was `new Date(startDate + "T00:00:00.000Z")` /
    // `new Date(endDate + "T23:59:59.999Z")` — an explicit UTC day boundary,
    // ~5.5h off from the real IST business day this app's date pickers
    // mean (see getISTDayBoundary). Records created before 5:30 AM IST on
    // startDate were excluded, and records created after 5:30 AM IST on
    // endDate leaked into the following day's UTC bucket.
    if (startDate && endDate) {
      whereCondition.createdAt = {
        [Op.between]: [
          getISTDayBoundary(startDate, "start"),
          getISTDayBoundary(endDate, "end"),
        ],
      };
    } else if (startDate) {
      whereCondition.createdAt = {
        [Op.gte]: getISTDayBoundary(startDate, "start"),
      };
    } else if (endDate) {
      whereCondition.createdAt = {
        [Op.lte]: getISTDayBoundary(endDate, "end"),
      };
    }

    /** --------------------------
     * 📦 Fetch Data
     * -------------------------- */
    const { count, rows } = await RecordSales.findAndCountAll({
      where: whereCondition,
      order: [["createdAt", "DESC"]],
      limit: pageSize,
      offset,
    });

    /** --------------------------
     * 🧠 Transform Data
     * -------------------------- */
    const updatedRows = rows.map((item: any, rowIndex: number) => {
      const data = item.toJSON();
      const { quotation, ...rest } = data;

      const finalQuotation = quotation?.quotation || quotation;

      if (finalQuotation?.items && Array.isArray(finalQuotation.items)) {
        finalQuotation.items = finalQuotation.items.map(
          (itm: any, itemIndex: number) => ({
            index: itemIndex + 1,
            ...itm,
          })
        );
      }

      return {
        ...rest,
        rowIndex: offset + rowIndex + 1,
        quotation: finalQuotation,
      };
    });

    /** --------------------------
     * ✅ Response (UNCHANGED)
     * -------------------------- */
    createSuccess(res, "Invoice list fetched successfully", {
      totalItems: count,
      currentPage: pageNumber,
      totalPages: Math.ceil(count / pageSize),
      pageSize,
      data: updatedRows,
    });

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const addReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData?.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const payload = req.body;



    // ✅ FIXED NORMALIZATION
    let reports: any[] = [];


    if (Array.isArray(payload)) {
      reports = payload;
    } else if (Array.isArray(payload.data)) {
      reports = payload.data;
    } else {
      reports = [payload];
    }

    if (!reports.length) {
      badRequest(res, "Payload cannot be empty");
      return;
    }

    // ✅ VALIDATION
    const allowedStatus = [
      "draft",
      "imported",
      "sent",
      "accepted",
      "rejected",
    ];

    const validateReport = (item: any, index: number) => {
      if (!item.date) throw new Error(`date is required at index ${index}`);
      if (!item.referenceNo) throw new Error(`referenceNo is required at index ${index}`);
      if (!item.customerName) throw new Error(`customerName is required at index ${index}`);

      if (item.openingAmount == null || isNaN(item.openingAmount)) {
        throw new Error(`openingAmount must be number at index ${index}`);
      }

      if (item.pendingAmount == null || isNaN(item.pendingAmount)) {
        throw new Error(`pendingAmount must be number at index ${index}`);
      }

      if (item.pendingAmount > item.openingAmount) {
        throw new Error(`pendingAmount > openingAmount at index ${index}`);
      }

      if (!item.dueOn || isNaN(new Date(item.dueOn).getTime())) {
        throw new Error(`Invalid dueOn at index ${index}`);
      }

      if (!Number.isInteger(item.overdueDays)) {
        throw new Error(`overdueDays must be integer at index ${index}`);
      }

      if (item.status && !allowedStatus.includes(item.status)) {
        throw new Error(`Invalid status at index ${index}`);
      }
    };

    reports.forEach((item, index) => validateReport(item, index));

    // ✅ DUPLICATE CHECK (referenceNo + date)
    const conditions = reports.map((item) => ({
      referenceNo: item.referenceNo,
      date: item.date,

    }));

    const existingReports = await Report.findAll({
      where: {
        [Op.or]: conditions,
      },
    });

    if (existingReports.length > 0) {
      const duplicates = existingReports
        .map((r: any) => `Ref: ${r.referenceNo}, Date: ${r.date}`)
        .join("; ");
      badRequest(res, `Duplicate reports found: ${duplicates}`);
      return;
    }

    // ✅ PREPARE DATA
    const finalData = reports.map((item) => ({
      ...item,
      userId: userData.userId,
      companyId: userData.companyId || userData.userId,
    }));

    let result;

    if (finalData.length === 1) {
      result = await Report.create(finalData[0]);
    } else {
      result = await Report.bulkCreate(finalData, {
        validate: true,
        returning: true,
      });
    }

    createSuccess(res, "Report added successfully", result);

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


// export const addReport = async (req: Request, res: Response): Promise<void> => {
//   try {
//     const userData = req.userData as JwtPayload;

//     if (!userData?.userId) {
//       badRequest(res, "Unauthorized request");
//       return;
//     }

//     const payload = req.body;

//     // ✅ Normalize to array
//     const reports = Array.isArray(payload) ? payload : [payload];

//     if (!reports.length) {
//       badRequest(res, "Payload cannot be empty");
//       return;
//     }

//     // ✅ Validation function
//     const validateReport = (item: any, index: number) => {
//       if (!item.date) {
//         throw new Error(`date is required at index ${index}`);
//       }

//       if (!item.referenceNo) {
//         throw new Error(`referenceNo is required at index ${index}`);
//       }

//       if (!item.customerName) {
//         throw new Error(`customerName is required at index ${index}`);
//       }

//       if (item.openingAmount == null || isNaN(item.openingAmount)) {
//         throw new Error(`openingAmount must be a number at index ${index}`);
//       }

//       if (item.openingAmount < 0) {
//         throw new Error(`openingAmount cannot be negative at index ${index}`);
//       }

//       if (item.pendingAmount == null || isNaN(item.pendingAmount)) {
//         throw new Error(`pendingAmount must be a number at index ${index}`);
//       }

//       if (item.pendingAmount < 0) {
//         throw new Error(`pendingAmount cannot be negative at index ${index}`);
//       }

//       if (item.pendingAmount > item.openingAmount) {
//         throw new Error(
//           `pendingAmount cannot be greater than openingAmount at index ${index}`
//         );
//       }

//       if (!item.dueOn || isNaN(new Date(item.dueOn).getTime())) {
//         throw new Error(`dueOn must be a valid date at index ${index}`);
//       }

//       if (item.overdueDays == null || !Number.isInteger(item.overdueDays)) {
//         throw new Error(`overdueDays must be an integer at index ${index}`);
//       }

//       if (item.overdueDays < 0) {
//         throw new Error(`overdueDays cannot be negative at index ${index}`);
//       }

//       const allowedStatus = [
//         "draft",
//         "imported",
//         "sent",
//         "accepted",
//         "rejected",
//       ];

//       if (item.status && !allowedStatus.includes(item.status)) {
//         throw new Error(`Invalid status at index ${index}`);
//       }
//     };

//     // ✅ Run validation
//     reports.forEach((item, index) => validateReport(item, index));

//     // ✅ Prepare data
//     const finalData = reports.map((item) => ({
//       ...item,
//       userId: userData.userId,
//       companyId: userData.companyId || userData.userId,
//     }));

//     let result;

//     if (finalData.length === 1) {
//       result = await Report.create(finalData[0]);
//     } else {
//       result = await Report.bulkCreate(finalData, {
//         validate: true,
//         returning: true,
//       });
//     }

//     createSuccess(
//       res,
//       finalData.length === 1
//         ? "Report added successfully"
//         : "Report added successfully",
//       result
//     );
//   } catch (error) {
//     const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";
//     badRequest(res, errorMessage);
//   }
// };


// export const addReport = async (req: Request, res: Response): Promise<void> => {
//   try {
//     const userData = req.userData as JwtPayload;

//     if (!userData?.userId) {
//       badRequest(res, "Unauthorized request");
//       return;
//     }

//     const payload = req.body;


//         if (referenceNo) {
//       whereCondition.referenceNo = referenceNo;
//     }

//     if (customerName) {
//       whereCondition.customerName = customerName;
//     }

//     if (date) {
//       // DB format: "2023-04-20T10:00:00.000Z"
//       // Input: "2023-04-20"
//       whereCondition.date = {
//         [Op.like]: `%${date}%`,
//       };
//     }

//     // ✅ Fetch latest matching record
//     const report = await Report.findOne({
//       where: whereCondition,
//       order: [["createdAt", "DESC"]],
//     });

//     if (!report) {
//       badRequest(res, "Report not found");
//       return;
//     }

//     // ==============================
//     // ✅ NORMALIZE INPUT (IMPORTANT)
//     // ==============================
//     let reports: any[] = [];

//     if (Array.isArray(payload)) {
//       // case: direct array
//       reports = payload;
//     } else if (Array.isArray(payload.data)) {
//       // case: { data: [...] }
//       reports = payload.data;
//     } else {
//       // case: single object
//       reports = [payload];
//     }

//     if (!reports.length) {
//       badRequest(res, "Payload cannot be empty");
//       return;
//     }

//     // ==============================
//     // ✅ VALIDATION
//     // ==============================
//     const allowedStatus = [
//       "draft",
//       "imported",
//       "sent",
//       "accepted",
//       "rejected",
//     ];

//     const validateReport = (item: any, index: number) => {
//       if (!item.date) {
//         throw new Error(`date is required at index ${index}`);
//       }

//       if (!item.referenceNo) {
//         throw new Error(`referenceNo is required at index ${index}`);
//       }

//       if (!item.customerName) {
//         throw new Error(`customerName is required at index ${index}`);
//       }

//       if (item.openingAmount == null || isNaN(item.openingAmount)) {
//         throw new Error(`openingAmount must be a number at index ${index}`);
//       }

//       if (item.openingAmount < 0) {
//         throw new Error(`openingAmount cannot be negative at index ${index}`);
//       }

//       if (item.pendingAmount == null || isNaN(item.pendingAmount)) {
//         throw new Error(`pendingAmount must be a number at index ${index}`);
//       }

//       if (item.pendingAmount < 0) {
//         throw new Error(`pendingAmount cannot be negative at index ${index}`);
//       }

//       if (item.pendingAmount > item.openingAmount) {
//         throw new Error(
//           `pendingAmount cannot be greater than openingAmount at index ${index}`
//         );
//       }

//       if (!item.dueOn || isNaN(new Date(item.dueOn).getTime())) {
//         throw new Error(`dueOn must be a valid date at index ${index}`);
//       }

//       if (item.overdueDays == null || !Number.isInteger(item.overdueDays)) {
//         throw new Error(`overdueDays must be an integer at index ${index}`);
//       }

//       if (item.overdueDays < 0) {
//         throw new Error(`overdueDays cannot be negative at index ${index}`);
//       }

//       if (item.status && !allowedStatus.includes(item.status)) {
//         throw new Error(`Invalid status at index ${index}`);
//       }
//     };

//     // Run validation
//     reports.forEach((item, index) => validateReport(item, index));

//     // ==============================
//     // ✅ PREPARE DATA
//     // ==============================
//     const finalData = reports.map((item) => ({
//       ...item,
//       userId: userData.userId,
//       companyId: userData.companyId || userData.userId,
//     }));

//     // ==============================
//     // ✅ INSERT DATA
//     // ==============================
//     let result;

//     if (finalData.length === 1) {
//       result = await Report.create(finalData[0]);
//     } else {
//       result = await Report.bulkCreate(finalData, {
//         validate: true,
//         returning: true,
//       });
//     }

//     // ==============================
//     // ✅ RESPONSE
//     // ==============================
//     createSuccess(
//       res,
//       "Report added successfully",
//       result
//     );

//   } catch (error) {
//     const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";
//     badRequest(res, errorMessage);
//   }
// };
export const getReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData?.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const {
      page = "1",
      limit = "10",
      search = "",
      referenceNo,
      startDate,
      endDate,
    } = req.query as any;

    const pageNumber = Math.max(Number(page) || 1, 1);
    const pageSize = Math.min(Number(limit) || 10, 50);
    const offset = (pageNumber - 1) * pageSize;

    // Team-scoped, not just the caller's own rows — a manager/admin needs to
    // see their whole team's outstanding balances, not only reports created
    // under their own userId (matches the scoping used for quotations/invoices).
    // ...and company-scoped, so an admin/manager assigned to more than one
    // company stops seeing the other company's reports after switching.
    // PERF: Fast variant — see getDashboardSummary; this endpoint is also
    // called from the dashboard, so its per-user latency compounds directly
    // into perceived dashboard load time.
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const childIds = await getCompanyScopedChildUserIdsFast(Number(userData.userId), callerCompanyId);
    const teamUserIds = [Number(userData.userId), ...childIds];

    // ✅ Use AND conditions (important)
    const andConditions: any[] = [
      { userId: { [Op.in]: teamUserIds } },
    ];

    // 🔍 Global search
    if (search) {
      andConditions.push({
        [Op.or]: [
          { referenceNo: { [Op.like]: `%${search}%` } },
          { customerName: { [Op.like]: `%${search}%` } },
        ],
      });
    }

    // 🎯 Reference filter (separate from search)
    if (referenceNo) {
      andConditions.push({
        referenceNo: { [Op.like]: `%${referenceNo}%` },
      });
    }

    // 📅 Date range filter (using createdAt)
    // FIX: was `new Date(startDate)`/`new Date(endDate)` — see
    // getISTDayBoundary; UTC-midnight start plus an un-widened end date
    // silently truncated the range's last day (this list's team-scoping was
    // already fixed separately and is untouched here).
    if (startDate && endDate) {
      andConditions.push({
        createdAt: {
          [Op.between]: [
            getISTDayBoundary(startDate, "start"),
            getISTDayBoundary(endDate, "end"),
          ],
        },
      });
    } else if (startDate) {
      andConditions.push({
        createdAt: {
          [Op.gte]: getISTDayBoundary(startDate, "start"),
        },
      });
    } else if (endDate) {
      andConditions.push({
        createdAt: {
          [Op.lte]: getISTDayBoundary(endDate, "end"),
        },
      });
    }

    const whereCondition = {
      [Op.and]: andConditions,
    };

    // ✅ Fetch data — tallyGuid/userId/companyId are internal sync/scoping
    // fields never rendered by either the dashboard widget or the full
    // Current Outstanding page; everything else here is displayed.
    const { count, rows } = await Report.findAndCountAll({
      where: whereCondition,
      attributes: [
        "id", "date", "referenceNo", "customerName",
        "openingAmount", "pendingAmount", "dueOn", "overdueDays", "status",
      ],
      order: [["createdAt", "DESC"]],
      limit: pageSize,
      offset,
    });

    // ✅ Add rowIndex
    const updatedRows = rows.map((item: any, rowIndex: number) => ({
      ...item.toJSON(),
      rowIndex: offset + rowIndex + 1,
    }));

    createSuccess(res, "Reports fetched successfully", {
      totalItems: count,
      currentPage: pageNumber,
      totalPages: Math.ceil(count / pageSize),
      pageSize,
      data: updatedRows,
    });

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


// export const getReportById = async (req: Request, res: Response): Promise<void> => {
//   try {
//     const userData = req.userData as JwtPayload;

//     if (!userData?.userId) {
//       badRequest(res, "Unauthorized request");
//       return;
//     }

//     const { id } = req.params;

//     const report = await Report.findOne({
//       where: {
//         id,
//         // userId: userData.userId,
//       },
//     });

//     if (!report) {
//       badRequest(res, "Report not found");
//       return;
//     }

//     createSuccess(res, "Report fetched successfully", report);
//   } catch (error) {
//     const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";
//     badRequest(res, errorMessage);
//   }
// };


export const getReportDetails = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData?.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { referenceNo, customerName, date } = req.query;

    // ❗ Require at least one filter
    if (!referenceNo && !customerName && !date) {
      badRequest(res, "At least one filter is required");
      return;
    }

    const whereCondition: any = {
      userId: userData.userId, // 🔐 security
    };

    // ✅ Flexible filters
    if (referenceNo) {
      whereCondition.referenceNo = referenceNo;
    }

    if (customerName) {
      whereCondition.customerName = customerName;
    }

    if (date) {
      // DB format: "2023-04-20T10:00:00.000Z"
      // Input: "2023-04-20"
      whereCondition.date = {
        [Op.like]: `%${date}%`,
      };
    }

    // ✅ Fetch latest matching record
    const report = await Report.findOne({
      where: whereCondition,
      order: [["createdAt", "DESC"]],
    });

    if (!report) {
      badRequest(res, "Report not found");
      return;
    }

    createSuccess(res, "Report fetched successfully", report);

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};
export const updateReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    if (!userData?.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

     const { referenceNo, customerName, date } = req.query;

    // ❗ require at least one identifier
    if (!referenceNo && !customerName && !date) {
      badRequest(res, "At least one filter is required");
      return;
    }

    const whereCondition: any = {
      userId: userData.userId, // keep security
    };

    // 🎯 referenceNo
    if (referenceNo && customerName && date) {
      whereCondition.referenceNo = referenceNo;
      whereCondition.customerName = customerName; 
      // whereCondition.date = date;
    }

    // 🎯 date (match full day)
   if (date) {
      // DB format: "2023-04-20T10:00:00.000Z"
      // Input: "2023-04-20"
      whereCondition.date = {
        [Op.like]: `%${date}%`,
      };
    }
    const payload = req.body;

    const report = await Report.findOne({
      where: whereCondition,
      order: [["createdAt", "DESC"]], // latest match
    });

    if (!report) {
      badRequest(res, "Report not found");
      return;
    }

    const updatedReport = await report.update(payload);

    createSuccess(res, "Report updated successfully", updatedReport);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const assignAdmin = async(req:Request, res:Response):Promise<void>=>{
  try{
    const userData = req.userData as JwtPayload;

    // FIX: req.params.id went straight into the Company.update() WHERE with
    // no ownership check at all (userData was read but never used), and the
    // route carried only tokenCheck — so ANY authenticated caller of ANY
    // role could re-point ANY company's adminId/managerId at themselves.
    // Since Company.adminId is one of the relationships hasCompanyAccess()
    // accepts, that was a self-service escalation into another tenant's
    // branches/departments/shifts/holidays. Same gate the rest of the
    // company-scoped modules already apply.
    const companyId = Number(req.params.id);
    if (!Number.isInteger(companyId) || companyId <= 0) {
      badRequest(res, "A valid company id is required");
      return;
    }
    if (!(await hasCompanyAccess(companyId, Number(userData.userId), userData.role as string))) {
      forbidden(res, "You do not have access to this company");
      return;
    }

   let obj:any={};
    if(req.body.adminId){
      obj.adminId=req.body.adminId;
    }
    if(req.body.managerId){
      obj.managerId=req.body.managerId;
    }
    const item = await Company.update(obj,{
      where:{
        id:companyId
      }
    });
    createSuccess(res, "Admin assigned successfully", item);
  }catch(error){
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
}

// forgotPassword/verifyOtp/changePassword have moved to src/modules/auth/
// — see auth.controller.ts/service.ts/repository.ts.

