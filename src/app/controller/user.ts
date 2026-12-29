import { notifyLeaveRequested } from "../../modules/leave/leaveNotify";
import * as PasswordOtp from "../../modules/passwordOtp/passwordOtp.service";
import { Op, fn, col, where, cast, literal } from "sequelize";
import { assertCancelAllowedForCompany, orderCompanyOf } from "../../modules/saleOrder/saleOrderCancel.service";
import { employeeIdSearchConditions } from "../../modules/shared/employeeIdSearch";
import { sequelize } from "../../config/dbConnection"
import PDFDocument from "pdfkit";
import puppeteer from "puppeteer";
import ejs from "ejs";
import path from "path";
// import logo from "../../../uploads/images/logo.jpeg"
import fs from "fs";
import pdfParse from "pdf-parse";
import bcrypt from "bcrypt";
import jwt, { JwtPayload } from "jsonwebtoken";
import { Request, Response } from "express-serve-static-core";
import { NextFunction } from "express";
import {
  createSuccess,
  getSuccess,
  badRequest,
  forbidden,
} from "../middlewear/errorMessage";
import { getBlockedTenantStatus, inactiveAccessMessage } from "../../modules/subscription/subscriptionLimit.service";
import { sendEmail, forgotpassword } from "../../config/email";
import { userHasPermission, checkPermission } from "../../config/checkPermission";
import {
  User,
  Category,
  Meeting,
  Device,
  Attendance,
  Leave,
  Expense,
  MeetingImage,
  MeetingCompany,
  SubCategory,
  MeetingUser,
  ExpenseImage,
  Quotations,
  Company,
  Branch,
  Shift,
  Department,
  Holiday,
  CompanyLeave,
  CompanyBank,
  Invoices,
  RecordSales,
  Report,
  Permission,
  UserPermission,
} from "../../config/dbConnection";
import { getTallyBranchLock, TALLY_LOCKED_ROLES } from "../../modules/shared/tallyBranchLock";
import * as Middleware from "../middlewear/comman";
import { getAllSubordinateIds } from "../middlewear/comman";
import { getCompanyScopedChildUserIds, getCompanyScopedChildUserIdsFast, getCompanyScopedOrgWideUserIds, getOrgWideUserIdsForCaller } from "../../modules/shared/userHierarchy";

// Everyone in the caller's company org (the company's admin(s) and their
// company-scoped trees; a tenant owner gets each company they own), always
// including the caller. Replaces Middleware.getAllSubordinateIds for the
// company-wide catalog/report lists below — that helper climbs the creator
// chain to the TENANT owner, so a tenant with several companies had every
// company's invoices, Tally report rows and categories mixed together.
const getCompanyOrgUserIds = async (userData: JwtPayload): Promise<number[]> => {
  const callerId = Number(userData.userId);
  const ids = await getOrgWideUserIdsForCaller(
    callerId,
    String(userData.role),
    userData.companyId != null ? Number(userData.companyId) : null
  );
  return Array.from(new Set([callerId, ...ids]));
};
import { getISTDateString, formatISTTime } from "../../modules/shared/dateUtils";
import { notifyMeetingScheduled } from "../../modules/meeting/meetingNotification";
import { statusForNewMeeting } from "../../modules/meeting/meetingStatus.rules";
import { getJobPersonalDetails } from "../../modules/shared/jobPersonalDetails";
import { leadsEnabledOrFalse } from "../../modules/lead/lead.access";
import { buildCelebrations } from "../../modules/birthday/celebrationInfo";
import {
  filesOf, photoUrlOf, getMeetingPhotoFlags, PHOTO_REQUIRED_META, MEETING_PHOTO_TYPES,
} from "../../modules/meeting/meetingPhoto";
import { getAccessibleCompanyIds, stripCompanyBankFields } from "../../modules/shared/companyAccess";
import { BALANCE_LEAVE_TYPES, countLeaveRequestDays, legacyTypesDrawingFrom, resolveLeaveTypeBalance, inferLegacyLeaveTypeEnum, isUnpaidLeaveType, findCompanyLeaveForLegacyType, validatePartialLeave } from "../../modules/leave/leave.service";
import * as LeaveController from "../../modules/leave/leave.controller";
import { resolveChargedDays } from "../../modules/leave/leaveCharge";
import * as AdminController from "./admin";
import * as InventoryService from "../../modules/inventory/inventory.service";
import { ServiceError } from "../../modules/shared/serviceError";
import { findRootCompanyId, isTeamRootRole, resolveUserCompanyId } from "../../modules/shared/rootCompany";
import { isValidCoordinate, isPlausibleLeg, getSalesPersonTravelSummary } from "../../modules/attendance/travelDistance.service";

// Expense category for claiming a day's tracked mileage allowance. Its amount
// is always computed here from that day's travel summary — never taken from
// the request — so a claim can't exceed what was actually travelled.
export const DAILY_TRAVEL_EXPENSE_CATEGORY = "Daily Travel & Mileage";

const VALID_LEAVE_TYPES = ["sick", "casual", "paid", "unpaid", "short_leave", "half_day"];

function getDistance(lat1: number, lon1: number, lat2: number, lon2: number) {
  const toRad = (value: number) => (value * Math.PI) / 180;

  const R = 6371; // Earth radius in KM

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
    Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) *
    Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
}

export const Register = async (req: Request, res: Response): Promise<void> => {
  try {
    const { phone } = req.body;

    const isExist = await User.findOne({
      where: { phone },
    }); // ✅ pass as an object

    if (isExist) {
      badRequest(res, "Phone number already exists");
    }
    const item = await User.create({
      phone,
      role: "user",
    });
    // tenant root: points to itself
    await item.update({ tenantId: (item as any).id });
    createSuccess(res, "admin register done", item);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const Login = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      email,
      password,
      tenantId,
      deviceToken,
      devicemodel,
      devicename,
      deviceType,
      deviceId,
    } = req.body || {};
    if (!email || !password) {
      badRequest(res, "Email and password are required");
      return;
    }

    // Tenant-scoped lookup: if tenantId provided, scope to that tenant; otherwise global
    const loginTenantId = tenantId ? Number(tenantId) : null;
    const user = await Middleware.FindByEmailInTenant(User, email, loginTenantId);
    if (!user) {
      badRequest(res, "Invalid email or password");
      return;
    }
    // ✅ Validate password
    const hashedPassword = user.getDataValue("password");
    const isPasswordValid = await bcrypt.compare(password, hashedPassword);
    if (!isPasswordValid) {
      badRequest(res, "Invalid email or password");
      return;
    }
    // Deactivated (or deleted) accounts can't sign in.
    const accountStatus = user.getDataValue("status");
    if (accountStatus === "deActive") {
      forbidden(res, "Your account has been deactivated. Please contact your admin.", { code: "ACCOUNT_DEACTIVATED" });
      return;
    }
    if (accountStatus && accountStatus !== "active") {
      badRequest(res, "Invalid email or password");
      return;
    }

    // ✅ Resolve companyId for token: employee → manager → admin → company
    const userId = user.getDataValue("id");
    const role = user.getDataValue("role");
    const createdBy = user.getDataValue("createdBy");

    // ✅ Only employee, manager and admin are allowed to log in
    if (role !== "employee" && role !== "manager" && role !== "admin") {
      badRequest(res, "Only sale person, manager and admin are allowed to login");
      return;
    }

    // ✅ Block login when the tenant's subscription is expired/suspended
    const blockedStatus = await getBlockedTenantStatus(userId, role, user.getDataValue("tenantId") ?? null);
    if (blockedStatus) {
      forbidden(res, inactiveAccessMessage(blockedStatus), { code: "SUBSCRIPTION_INACTIVE", status: blockedStatus });
      return;
    }

    let companyId: number | null = null;

    if (role === "admin") {
      const company = await (Company as any).findOne({
        where: { adminId: userId },
        attributes: ["id"],
      });
      companyId = company ? company.id : null;
    } else if (role === "manager") {
      const company = await (Company as any).findOne({
        where: { managerId: userId },
        attributes: ["id"],
      });
      companyId = company ? company.id : null;
    } else {
      // Walk up the creator chain to find the root admin, then resolve company
      let currentId = userId;
      let rootAdminId: number | null = null;

      while (true) {
        const currentUser = await User.findByPk(currentId, {
          include: [{
            model: User,
            as: "creators",
            attributes: ["id", "role"],
            through: { attributes: [] },
          }],
        });

        const plain = currentUser?.get({ plain: true }) as any;
        const creator = plain?.creators?.[0] || null;

        if (!creator) {
          if (isTeamRootRole(plain?.role)) {
            rootAdminId = currentId;
          }
          break;
        }

        // Stops at the first admin or tenant owner ("user") — see shared/rootCompany.
        if (isTeamRootRole(creator.role)) {
          rootAdminId = creator.id;
          break;
        }

        currentId = creator.id;
      }

      // Primary admin → assigned admin (CompanyAdmin) → tenant owner.
      companyId = await findRootCompanyId(rootAdminId);
    }
    console.log(`Login attempt: userId=${userId}, role=${role}, resolvedCompanyId=${companyId}`);
    // ✅ Create access & refresh tokens (channel "mobile" — see shared/attendanceAccess)
    const { accessToken, refreshToken } = Middleware.CreateToken(
      String(userId),
      String(role),
      companyId,
      "mobile",
      { deviceId, deviceName: devicename || devicemodel, deviceType }
    );

    // The refresh token is no longer written to users.refreshToken: nothing
    // ever read it back (tokens are verified by JWT signature only), so it
    // was just a long-lived credential stored in plain text.

    if (deviceToken) {
      // ✅ Check if this device (token or ID) is already registered
      const existing = await Device.findOne({
        where: {
          [Op.or]: [
            { deviceToken },
            ...(deviceId ? [{ deviceId }] : [])
          ]
        }
      });

      if (!existing) {
        await Device.create({
          userId: user?.id,
          deviceToken,
          deviceType,
          deviceId,
          devicemodel,
          devicename,
          isActive: true, // ✅ REQUIRED
        });
      } else {
        // ✅ If it exists (even for another user), transfer it to the current user
        await existing.update({
          userId: user.id,
          deviceToken, // Update token in case it's new (e.g. after reinstall)
          deviceType,
          devicemodel,
          devicename,
          deviceId,
          isActive: true,
        });
      }
    }
    const userData = user.toJSON();
    delete userData.password;
    // delete userData.refreshToken;
    // delete userData.createdAt;
    // delete userData.updatedAt;

    const enrichedUser = {
      ...userData,
      city: "Zirakpur",
      state: "Punjab",
      country: "India"
    };
    createSuccess(res, "Login successful", {
      accessToken,
      refreshToken,
      user: enrichedUser
    });


  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const GetProfile = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const loggedInId = Number(userData.userId);

    // ✅ Step 1: Fetch the logged-in user's own profile
    const item = await User.findByPk(loggedInId, {
      include: [
        {
          model: Branch,
          as: "branch",
        },
        {
          model: Department,
          as: "department",
        }
      ],
    });
    if (!item) {
      badRequest(res, "User not found");
      return;
    }
    const profile = item.get({ plain: true }) as any;

    // FIX: serialized every column of the User model into the response,
    // including the caller's own bcrypt password hash and their live
    // refreshToken (a fully-usable credential on its own, see CreateToken/
    // tokenCheck) — on every single mobile profile fetch. The /admin
    // counterpart (AuthService.getProfile) already strips these; this one
    // didn't. Strip before any further processing/response.
    delete profile.password;
    delete profile.refreshToken;
    delete profile.otp;
    delete profile.otpExpiry;
    Object.assign(profile, await getJobPersonalDetails(loggedInId));
    // Leads module switch — the app shows the Leads menu only when true.
    profile.leadsEnabled = await leadsEnabledOrFalse(loggedInId);
    // Birthday + work anniversary (next date, days left, isToday).
    profile.celebrations = buildCelebrations(profile.dob, profile.dateOfJoining);

    // ✅ Step 2: Walk UP the hierarchy to find the root admin
    // Chain: employee → manager → admin
    // We keep going until we find someone with role "admin" or "super_admin"
    let currentId = loggedInId;
    let rootAdminId: number | null = null;
    let parentUser: any = null;       // direct parent of the logged-in user
    let isFirst = true;               // track first level = direct parent

    while (true) {
      // Find who created the current user
      const currentUser = await User.findByPk(currentId, {
        include: [{
          model: User,
          as: "creators",           // 👈 "creators" = who created this user (parent)
          attributes: ["id", "firstName", "lastName", "email", "role"],
          through: { attributes: [] },
        }],
      });

      const plain = currentUser?.get({ plain: true }) as any;
      const creator = plain?.creators?.[0] || null;

      // Save direct parent (first iteration only)
      if (isFirst) {
        parentUser = creator
          ? { id: creator.id, firstName: creator.firstName, lastName: creator.lastName, email: creator.email, role: creator.role }
          : null;
        isFirst = false;
      }

      if (!creator) {
        // No more parents — stop here; current user is the root
        if (isTeamRootRole(plain?.role)) {
          rootAdminId = currentId;
        }
        break;
      }

      // If the creator is an admin / tenant owner / super_admin → they are the root
      if (isTeamRootRole(creator.role)) {
        rootAdminId = creator.id;
        break;
      }

      // Otherwise go up one more level
      currentId = creator.id;
    }

    // ✅ Step 3: Attach the direct parent to the profile
    profile.parent = parentUser;

    // ✅ Step 4: Fetch the company linked to the root admin
    // employee → manager → admin → company. Primary admin → assigned admin
    // (CompanyAdmin) → tenant owner — see shared/rootCompany.
    const rootCompanyId = await findRootCompanyId(rootAdminId);
    if (rootCompanyId) {
      const company = await Company.findOne({
        where: { id: rootCompanyId },
        include: [
          {
            model: CompanyBank,
            as: "companyBanks",
            required: false,
          },
           { model: Branch, as: "branches" },
        ],
        // 👈 company where adminId = root admin's ID
      });
      profile.company = company || null;
    } else {
      // If the user IS the admin themselves, find their own company
      if (userData.role === "admin" || userData.role === "super_admin") {
        const company = await Company.findOne({
          where: { adminId: loggedInId },
        });
        profile.company = company || null;
      } else {
        profile.company = null;
      }
    }

    // FIX: profile.company.branches (the company's FULL branch list) was
    // included unconditionally for every role, including employee — any
    // employee's own profile fetch always exposed every branch in the
    // company. Now admin-gated per user (User Management page toggle,
    // default OFF — see schemaExtensions.ts's ensureBranchVisibilityToggle):
    // only when canViewAllBranches is explicitly true does a employee see
    // the full list here. Every other role is unaffected.
    // NOTE: profile.company above is assigned the raw Sequelize instance
    // (not .get({ plain: true })'d) — deleting a property off it doesn't
    // actually change what its own toJSON() serializes, so it has to be
    // flattened to a plain object first for the delete below to take effect
    // on the response actually sent.
    if (profile.company && typeof profile.company.get === "function") {
      profile.company = profile.company.get({ plain: true });
    }
    if (userData.role === "employee" && profile.company && !profile.canViewAllBranches) {
      delete profile.company.branches;
    }

    // Tally connected → employees and managers get only the main branch,
    // whatever the Branch List toggle says (shared/tallyBranchLock.ts).
    // Not connected → the toggle rule above, unchanged. branchListMode tells
    // the app which rule applied (additive field).
    if (profile.company?.id && TALLY_LOCKED_ROLES.includes(String(userData.role))) {
      const lock = await getTallyBranchLock(Number(profile.company.id));
      if (lock?.tallyConnected) {
        profile.company.branches = lock.mainBranch
          ? await Branch.findAll({ where: { id: lock.mainBranch.id } })
          : [];
        profile.company.branchListMode = "tally_main_branch";
      } else {
        profile.company.branchListMode =
          userData.role === "employee" && !profile.canViewAllBranches ? "hidden" : "all";
      }
    }

    // ✅ Step 5: For employee — include the admin's granted permissions
    if (userData.role === "employee" && rootAdminId && profile.company?.id) {
      const adminPerms = await UserPermission.findAll({
        where: { userId: rootAdminId, companyId: profile.company.id },
        include: [{
          model: Permission,
          as: "permission",
          attributes: ["module", "action", "description"],
        }],
      });
      profile.adminPermissions = adminPerms.map((p: any) => ({
        module: p.permission.module,
        action: p.permission.action,
        description: p.permission.description,
      }));
    }

    // Company-configured leave types (not a fixed list) — the app should send
    // companyLeaveId from here when applying leave via POST /leave.
    const leaveCompanyId = profile.company?.id ?? (userData?.companyId ? Number(userData.companyId) : null);
    const companyLeaves = leaveCompanyId
      ? await CompanyLeave.findAll({
          where: { companyId: leaveCompanyId },
          attributes: ["id", "leaveName", "leaveCode", "leavesPerYear", "carryForward", "carryForwardLimit", "isPaid"],
          order: [["leaveName", "ASC"]],
        })
      : [];
    profile.companyLeaves = companyLeaves.map((lt: any) => ({
      companyLeaveId: lt.id,
      leaveName: lt.leaveName,
      leaveCode: lt.leaveCode,
      leavesPerYear: lt.leavesPerYear,
      carryForward: !!lt.carryForward,
      carryForwardLimit: lt.carryForwardLimit || 0,
      isPaid: lt.isPaid !== false,
      leave_type: inferLegacyLeaveTypeEnum(lt.leaveName),
    }));

    createSuccess(res, "user details", profile);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};






export const UpdateProfile = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    const { firstName, lastName } = req.body || {};

    // ✅ Build update object dynamically
    const updates: any = {};
    if (firstName) updates.firstName = firstName;
    if (lastName) updates.lastName = lastName;

    // ✅ File upload (Multer-S3 case)
    if (req.file && (req.file as any).location) {
      updates.profile = (req.file as any).location;
    }
    // ✅ No valid field to update
    if (Object.keys(updates).length === 0) {
      badRequest(res, "No valid fields provided to update");
      return;
    }
    // ✅ Run update
    const updatedUser = await Middleware.Update(
      User,
      Number(userData.userId),
      updates
    );

    if (!updatedUser) {
      badRequest(res, "User not found");
      return;
    }

    createSuccess(res, "Profile updated successfully");
  } catch (error: any) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return;
  }
};

export const MySalePerson = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { page = 1, limit = 10, search = "", role: filterRole, shiftId, branchId, managerId } = req.query;

    const pageNum = Number(page);
    const limitNum = Number(limit);
    const offset = (pageNum - 1) * limitNum;

    const userData = req.userData as JwtPayload;
    const callerId = Number(userData.userId);
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;

    // Whose team this request is for — defaults to the caller's own, but an
    // explicit managerId lets an admin/tenant-owner browse a specific
    // manager's team (the meeting scheduler does this). Only allowed when
    // that manager is actually inside the caller's own company-scoped
    // hierarchy: this used to accept ANY managerId with no ownership check
    // at all, so any authenticated caller could harvest a stranger's team
    // roster (name/email/phone) just by guessing an id.
    let targetUserId = callerId;
    if (managerId !== undefined && Number(managerId) !== callerId) {
      const requestedId = Number(managerId);
      const callerTeam = await getCompanyScopedChildUserIdsFast(callerId, callerCompanyId);
      if (!callerTeam.includes(requestedId)) {
        badRequest(res, "You are not authorized to view this manager's team");
        return;
      }
      targetUserId = requestedId;
    }

    /** ✅ Search condition */
    // Employees the owner deleted are hidden from managers.
    const where: any = { status: { [Op.ne]: "delete" } };
    // The endpoint's whole purpose is "my sale persons" — default the role
    // filter accordingly so a recursive team lookup (which also picks up
    // any intermediate managers) doesn't hand back the wrong role. Still
    // overridable for the rare caller that explicitly wants something else.
    where.role = filterRole || "employee";
    if (shiftId) where.shiftId = Number(shiftId);
    if (branchId) where.branchId = Number(branchId);
    if (search) {
      where[Op.or] = [
        { firstName: { [Op.iLike]: `%${search}%` } },
        { lastName: { [Op.iLike]: `%${search}%` } },
        { email: { [Op.iLike]: `%${search}%` } },
        { phone: { [Op.iLike]: `%${search}%` } },
        // EMP code + company Employee ID (DVT160)
        ...employeeIdSearchConditions(search),
      ];
    }

    // FIX: was getAllChildUserIds (pure who-created-whom, no notion of
    // company) on some callers and a single-level createdUsers include with
    // NO company scoping at all on others (the /admin/mysaleperson route
    // this same handler now also serves) — either way, a manager/admin
    // assigned to more than one company kept seeing every person they ever
    // created, including the other company's employees, after switching
    // company. Scope the FULL recursive team to the company this token is
    // currently acting in, for every caller uniformly.
    const childIds = await getCompanyScopedChildUserIdsFast(targetUserId, callerCompanyId);
    if (childIds.length === 0) {
      createSuccess(res, "My sale persons", { page: pageNum, limit: limitNum, total: 0, rows: [] });
      return;
    }

    where.id = { [Op.in]: childIds };
    const { count, rows } = await User.findAndCountAll({
      where,
      attributes: ["id", "employeeCode", "firstName", "lastName", "email", "phone", "role", "shiftId", "branchId", "departmentId"],
      include: [
        { model: Branch, as: "branch", attributes: ["id", "branchName", "branchCode"], required: false },
        { model: Shift, as: "shift", attributes: ["id", "shiftName", "startTime", "endTime"], required: false },
        { model: Department, as: "department", attributes: ["id", "deptName", "deptCode"], required: false },
      ],
      limit: limitNum,
      offset,
      order: [["firstName", "ASC"]],
    });

    createSuccess(res, "My sale persons", {
      page: pageNum,
      limit: limitNum,
      total: count,
      rows,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};



export const getLastMeeting = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;

    if (!finalUserId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { page = 1, limit = 10, search } = req.query as any;

    const pageNumber = Number(page);
    const pageLimit = Number(limit);
    const offset = (pageNumber - 1) * pageLimit;

    // FIX: was Middleware.getAllSubordinateIds — climbs to the company root
    // and walks every descendant back down with NO company filtering at all,
    // so an admin/manager assigned to more than one company saw the other
    // company's clients/meetings mixed in here. getCompanyScopedOrgWideUserIds
    // does the same "whole company" walk but filters by the company this
    // token is currently acting in.
    const allUserIds = await getCompanyScopedOrgWideUserIds(
      Number(finalUserId),
      userData?.companyId ? Number(userData.companyId) : null
    );

    // ✅ Root filter (ONLY this controls main records)
    const whereCondition: any = {
      userId: { [Op.in]: allUserIds },
    };

    // ✅ Search filter
    if (search) {
      const searchTerm = `%${search}%`;
      whereCondition[Op.or] = [
        {
          name: {
            [Op.iLike]: searchTerm,
          },
        },
        {
          companyName: {
            [Op.iLike]: searchTerm,
          },
        },
        {
          "$MeetingCompanies.company_name$": {
            [Op.iLike]: searchTerm,
          },
        },
        {
          "$MeetingCompanies.person_name$": {
            [Op.iLike]: searchTerm,
          },
        },
        {
          "$MeetingCompanies.company_email$": {
            [Op.iLike]: searchTerm,
          },
        },
        {
          mobile: {
            [Op.iLike]: searchTerm,
          },
        },
        {
          email: {
            [Op.iLike]: searchTerm,
          },
        },
      ];
    }

    const { rows, count } = await MeetingUser.findAndCountAll({
      where: whereCondition,
      limit: pageLimit,
      offset,
      order: [["createdAt", "DESC"]],

      include: [
        {
          model: MeetingCompany,
          required: false, // ✅ keep all users

          include: [
            {
              model: Meeting,
              where: { userId: { [Op.in]: allUserIds } }, // filter meetings only
              required: false, // ✅ IMPORTANT: do not filter users

              include: [
                {
                  model: MeetingImage,
                },
              ],
            },
          ],
        },
      ],

      distinct: true,     // ✅ correct count with joins
      subQuery: false,    // ✅ avoids pagination/count issues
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

// GET /api/my-clients — only the clients currently owned by (assigned to)
// the logged-in user, i.e. meeting_users.user_id = token userId. Unlike
// /clientmeeting this does NOT expand to the org-wide user list.
// Query: page, limit, search (name/companyName/email/mobile/city),
//        customerType, city, state.
export const getMyClients = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const userId = Number(userData?.userId);

    console.log(`getMyClients called by userId=${userData}, query=${JSON.stringify(req.query)}`);

    if (!userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const { page = 1, limit = 10, search, customerType, city, state } = req.query as any;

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
      ],
      order: [["createdAt", "DESC"], ["id", "DESC"]],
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

export const CreateMeeting = async (
  req: Request,
  res: Response
): Promise<void> => {
  const transaction = await sequelize.transaction();

  try {
    const userData = req.userData as JwtPayload;
    const tokenUserId = userData?.userId;

    let {
      userName,
      userMobile,
      userEmail,
      companyName,
      personName,
      mobileNumber,
      customerType,
      companyEmail,
      meetingPurpose,
      categoryId,
      subCategoryId,
      status,
      latitude_in,
      longitude_in,
      meetingTimeIn,
      scheduledTime,
      state,
      city,
      country,
      address,
      gstNumber,
      remarks,
      pincode,
    } = req.body || {};
    // Trim all string inputs to avoid trailing space errors in enums
    if (typeof customerType === "string") customerType = customerType.trim();
    if (typeof meetingPurpose === "string") meetingPurpose = meetingPurpose.trim();
    if (typeof status === "string") status = status.trim();
    if (typeof companyName === "string") companyName = companyName.trim();
    if (typeof personName === "string") personName = personName.trim();
    if (typeof mobileNumber === "string") mobileNumber = mobileNumber.trim();
    if (typeof companyEmail === "string") companyEmail = companyEmail.trim();
    if (typeof gstNumber === "string") gstNumber = gstNumber.trim();
    if (typeof remarks === "string") remarks = remarks.trim();

    /** Required fields */
    const requiredFields: Record<string, any> = {
      // userMobile,  <-- Usually optional if they are a new lead
      companyName,
      personName,
      mobileNumber,
      meetingPurpose,
      categoryId,
      // subCategoryId,
      status,
    };

    for (const key in requiredFields) {
      if (!requiredFields[key]) {
        await transaction.rollback();
        badRequest(res, `${key} is required`);
        return;
      }
    }

    const finalUserId = tokenUserId;

    // Meeting-in photo (optional, or required per employee — see
    // modules/meeting/meetingPhoto.ts). Only a meeting that starts now
    // (status "in") takes it; a scheduled one takes it when it starts.
    const imageFiles = filesOf(req, "image");
    const inPhotoFile = filesOf(req, "meetingInPhoto")[0];
    if (inPhotoFile && !MEETING_PHOTO_TYPES.includes(inPhotoFile.mimetype)) {
      await transaction.rollback();
      badRequest(res, "Only JPG, PNG or WEBP images are allowed for meeting photos.");
      return;
    }
    if (status === "in") {
      const { inRequired } = await getMeetingPhotoFlags(Number(finalUserId));
      if (inRequired && !inPhotoFile) {
        await transaction.rollback();
        badRequest(res, "A meeting-in photo is required. Please take a photo to start the meeting.", PHOTO_REQUIRED_META("in"));
        return;
      }
    }

    /** --------------------------
     * 1️⃣ Check / Store the Person we are meeting (MeetingUser)
     * This acts as an address book for the Employee's external clients
     * -------------------------- */
    let meetingContactUser = null;

    // Use the explicit userMobile if provided, otherwise fallback to the company mobileNumber
    const contactMobile = userMobile || mobileNumber;
    const contactName = userName || personName;
    const contactEmail = userEmail;

    if (contactMobile) {
      meetingContactUser = await MeetingUser.findOne({
        where: {
          mobile: contactMobile,
          ...(contactEmail && { email: contactEmail }),
          ...(contactName && { name: contactName })
        },
      });

      if (!meetingContactUser) {
        meetingContactUser = await MeetingUser.create(
          {
            name: contactName,
            mobile: contactMobile,
            email: contactEmail,
            userId: finalUserId,
            state,
            city,
            country,
            address,
            gstNumber,
            remarks,
            pincode,
            // meetingUserId: meetingContactUser?.id,
          },
          { transaction }
        );
      }
    }

    /** --------------------------
     * 2️⃣ Check Active Meeting
     * -------------------------- */
    const activeMeeting = await Meeting.findOne({
      where: {
        userId: finalUserId,
        status: "in",
      },
    });

    if (activeMeeting) {
      await transaction.rollback();
      // FIX: was template-literal interpolation of a raw Date
      // (`${activeMeeting.meetingTimeIn}`), which implicitly calls
      // Date#toString() — that renders in the server process's OS-local
      // timezone (e.g. shows a UTC wall-clock time on a non-IST host)
      // instead of the IST time an Indian mobile user expects to see.
      // formatISTTime renders the real IST wall-clock time regardless of
      // server OS timezone.
      badRequest(
        res,
        `You already have an active meeting started at ${formatISTTime(new Date(activeMeeting.meetingTimeIn))} IST`
      );
      return;
    }

    /** --------------------------
     * 3️⃣ Find or Create Company
     * -------------------------- */
    // FIX: companyEmail is optional, but an omitted one went into the WHERE
    // as `undefined` and Sequelize refused the query ("WHERE parameter
    // company_email has invalid undefined value") — so a meeting without a
    // client e-mail could never be created. No e-mail now matches a company
    // saved without one.
    const companyEmailValue = companyEmail ? companyEmail : null;
    let company = await MeetingCompany.findOne({
      where: {
        companyName,
        personName,
        mobileNumber,
        companyEmail: companyEmailValue ?? { [Op.or]: [null, ""] },
      },
    });

    if (!company) {
      company = await MeetingCompany.create(
        {
          companyName,
          personName,
          mobileNumber,
          companyEmail: companyEmailValue,
          customerType,
          state,
          city,
          country,
          address,
          gstNumber,
          remarks,
          pincode,
          meetingUserId: meetingContactUser?.id, // Link to Client
        },
        { transaction }
      );

    }
    const parseDateSafely = (dateStr: any) => {
      if (!dateStr || dateStr === "Invalid date" || dateStr === "") return null;
      const parsed = new Date(dateStr);
      return isNaN(parsed.getTime()) ? null : parsed;
    };


    const validMeetingTimeIn = parseDateSafely(meetingTimeIn);
    const validScheduledTime = parseDateSafely(scheduledTime);
    // Created with a check-in time = already started: save as "in", not "scheduled".
    status = statusForNewMeeting(status, validMeetingTimeIn);

    const meeting = await Meeting.create(
      {
        userId: finalUserId,
        meetingUserId: meetingContactUser?.id,
        companyId: company.id,
        meetingPurpose,
        categoryId,
        subCategoryId,
        status,
        meetingTimeIn: validMeetingTimeIn,
        latitude_in,
        longitude_in,
        pincode,
        scheduledTime: validScheduledTime,
        meetingInPhoto: status === "in" ? photoUrlOf(inPhotoFile) : null,
      },
      { transaction }
    );

    /** --------------------------
     * 5️⃣ Save Images
     * -------------------------- */
    const files = imageFiles as Express.MulterS3.File[];
    if (files?.length) {
      const images = files.map((file) => ({
        meetingId: meeting.id,
        meetingUserId: meetingContactUser?.id,  // Link to Client
        image: file.location,
      }));
      await MeetingImage.bulkCreate(images, { transaction });
    }
    await transaction.commit();

    // Self-scheduled meeting: remind the employee (in-app + push). Only after
    // commit, and not awaited, so it never affects the response.
    if (status === "scheduled" && validScheduledTime) {
      void notifyMeetingScheduled({
        meetingId: meeting.id,
        employeeId: Number(finalUserId),
        schedulerId: Number(finalUserId),
        meetingUserId: meetingContactUser?.id,
        scheduledTime: validScheduledTime,
      });
    }

    createSuccess(res, "Meeting successfully created", meeting);
  } catch (error) {
    await transaction.rollback();
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

// export const EndMeeting = async (
//   req: Request,
//   res: Response
// ): Promise<void> => {
//   try {
//     const userData = req.userData as JwtPayload;
//     const finalUserId = userData?.userId;
//     const { meetingId, latitude_out, longitude_out, remarks } = req.body || {};

//     // ✅ Validations
//     if (!meetingId) {
//       badRequest(res, "meetingId is required");
//       return;
//     }
//     if (!latitude_out || !longitude_out) {
//       badRequest(res, "latitude_out and longitude_out are required");
//       return;
//     }

//     // ✅ Check meeting exists and is active
//     const isExist = await Meeting.findOne({
//       where: {
//         id: meetingId,
//         userId: finalUserId,
//         status: "in",
//       },
//     });
//     if (!isExist) {
//       badRequest(res, "No active meeting found with this meetingId");
//       return;
//     }

//     // ✅ Update remarks if provided
//     if (remarks) {
//       const company = await MeetingCompany.findByPk(isExist.companyId);
//       if (company) await company.update({ remarks });
//     }

//     // ✅ Mark meeting as ended
//     isExist.status = "out";
//     isExist.latitude_out = latitude_out;
//     isExist.longitude_out = longitude_out;
//     isExist.meetingTimeOut = new Date();
//     await isExist.save();

//     // ✅ Day range
//     const startOfDay = new Date();
//     startOfDay.setHours(0, 0, 0, 0);
//     const endOfDay = new Date();
//     endOfDay.setHours(23, 59, 59, 999);

//     // ✅ Get today's attendance (starting point)
//     const attendance = await Attendance.findOne({
//       where: {
//         employee_id: finalUserId,
//         date: { [Op.between]: [startOfDay, endOfDay] },
//       },
//       attributes: ["id", "latitude_in", "longitude_in"],
//     });

//     // ✅ Get all OTHER completed meetings today (excluding current)
//     const previousMeetings = await Meeting.findAll({
//       where: {
//         userId: finalUserId,
//         status: "out",
//         id: { [Op.ne]: isExist.id },
//         meetingTimeOut: { [Op.between]: [startOfDay, endOfDay] },
//       },
//       attributes: ["id", "latitude_out", "longitude_out", "meetingTimeOut", "legDistance"],
//       order: [["meetingTimeOut", "ASC"]],
//     });

//     // ✅ Calculate leg distance (previous point → this meeting)
//     let legDistance = 0;

//     if (previousMeetings.length === 0) {
//       // First meeting of the day → distance from attendance check-in
//       if (
//         attendance?.latitude_in &&
//         attendance?.longitude_in &&
//         isExist.latitude_out &&
//         isExist.longitude_out
//       ) {
//         const lat1 = parseFloat(attendance.latitude_in);
//         const lon1 = parseFloat(attendance.longitude_in);
//         const lat2 = parseFloat(isExist.latitude_out);
//         const lon2 = parseFloat(isExist.longitude_out);

//         if (!isNaN(lat1) && !isNaN(lon1) && !isNaN(lat2) && !isNaN(lon2)) {
//           legDistance = getDistance(lat1, lon1, lat2, lon2);
//         }
//       }
//     } else {
//       // Nth meeting → distance from last completed meeting
//       const lastMeeting = previousMeetings[previousMeetings.length - 1];

//       if (
//         lastMeeting.latitude_out &&
//         lastMeeting.longitude_out &&
//         isExist.latitude_out &&
//         isExist.longitude_out
//       ) {
//         const lat1 = parseFloat(lastMeeting.latitude_out);
//         const lon1 = parseFloat(lastMeeting.longitude_out);
//         const lat2 = parseFloat(isExist.latitude_out);
//         const lon2 = parseFloat(isExist.longitude_out);

//         if (!isNaN(lat1) && !isNaN(lon1) && !isNaN(lat2) && !isNaN(lon2)) {
//           legDistance = getDistance(lat1, lon1, lat2, lon2);
//         }
//       }
//     }

//     // ✅ Sum all previous leg distances + current leg = total for the day
//     const previousTotal = previousMeetings.reduce((sum, m) => {
//       const leg = parseFloat(m.legDistance || "0");
//       return sum + (isNaN(leg) ? 0 : leg);
//     }, 0);

//     const totalDistance = previousTotal + legDistance;

//     // ✅ Save leg + total on current meeting
//     isExist.legDistance = legDistance.toFixed(2).toString();
//     isExist.totalDistance = totalDistance.toFixed(2).toString();
//     await isExist.save();

//     createSuccess(res, "Meeting ended successfully", {
//       meetingId: isExist.id,
//       legDistance: `${isExist.legDistance} km`,   // e.g. "7.00 km"  (M1 → M2)
//       totalDistance: `${isExist.totalDistance} km`, // e.g. "12.00 km" (A → M1 → M2)
//     });

//   } catch (error) {
//     const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";
//     badRequest(res, errorMessage);
//   }
// };





export const EndMeeting = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;

    const {
      meetingId,
      latitude_out,
      longitude_out,
      remarks,
    } = req.body || {};

    // ✅ Validations
    if (!meetingId) {
      badRequest(res, "meetingId is required");
      return;
    }

    if (!latitude_out || !longitude_out) {
      badRequest(
        res,
        "latitude_out and longitude_out are required"
      );
      return;
    }

    if (!isValidCoordinate(latitude_out, longitude_out)) {
      badRequest(res, "Invalid location coordinates");
      return;
    }

    // ✅ Check meeting exists
    const isExist = await Meeting.findOne({
      where: {
        id: meetingId,
        userId: finalUserId,
        status: "in",
      },
    });

    if (!isExist) {
      badRequest(
        res,
        "No active meeting found with this meetingId"
      );
      return;
    }

    // Meeting-out photo (optional, or required per employee — see
    // modules/meeting/meetingPhoto.ts). Checked before anything is saved.
    // The route now uses .fields(), so the selfie arrives in req.files under
    // "meetingOutPhoto" (not req.file), alongside the optional "meetingOutImages".
    const outPhotoFile = filesOf(req, "meetingOutPhoto")[0];
    const outImageFiles = filesOf(req, "meetingOutImages");
    const { outRequired } = await getMeetingPhotoFlags(Number(finalUserId));
    if (outRequired && !outPhotoFile) {
      badRequest(res, "A meeting-out photo is required. Please take a photo to end the meeting.", PHOTO_REQUIRED_META("out"));
      return;
    }

    // ✅ Update remarks
    if (remarks) {
      const company = await MeetingCompany.findByPk(
        isExist.companyId
      );

      if (company) {
        await company.update({ remarks });
      }
    }

    // ✅ End Meeting
    isExist.status = "out";
    isExist.latitude_out = latitude_out;
    isExist.longitude_out = longitude_out;
    isExist.meetingTimeOut = new Date();
    if (outPhotoFile) isExist.meetingOutPhoto = photoUrlOf(outPhotoFile);

    await isExist.save();

    // ✅ Meeting-out attachment images (optional, multiple). Stored in
    // meeting_images with stage "out" so they stay distinct from the
    // meeting-in images saved at creation (stage "in").
    const outImageUrls: string[] = [];
    if (outImageFiles.length) {
      await MeetingImage.bulkCreate(
        outImageFiles.map((file: any) => {
          const url = photoUrlOf(file);
          if (url) outImageUrls.push(url);
          return {
            meetingId: isExist.id,
            meetingUserId: isExist.meetingUserId ?? null,
            image: url,
            stage: "out",
          };
        })
      );
    }

    // ✅ Day Start & End
    // FIX: was new Date() + setHours(0,0,0,0)/(23,59,59,999) — setHours
    // operates in the server process's OS-local timezone, only landing on
    // the IST calendar day if the OS timezone happens to be Asia/Kolkata
    // (not guaranteed on the production host). Parsing an ISO string with
    // an explicit "+05:30" offset is not OS-timezone-dependent.
    const istToday = getISTDateString();
    const startOfDay = new Date(`${istToday}T00:00:00.000+05:30`);
    const endOfDay = new Date(`${istToday}T23:59:59.999+05:30`);

    // ✅ Get Attendance
    const attendance = await Attendance.findOne({
      where: {
        employee_id: finalUserId,
        date: {
          [Op.between]: [startOfDay, endOfDay],
        },
      },
      attributes: [
        "id",
        "latitude_in",
        "longitude_in",
        "punch_in",
      ],
    });

    // ✅ Previous Meetings
    const previousMeetings = await Meeting.findAll({
      where: {
        userId: finalUserId,
        status: "out",
        id: {
          [Op.ne]: isExist.id,
        },
        meetingTimeOut: {
          [Op.between]: [startOfDay, endOfDay],
        },
      },
      attributes: [
        "id",
        "latitude_in",
        "longitude_in",
        "meetingTimeIn",
        "meetingTimeOut",
        "legDistance",
      ],
      order: [["meetingTimeOut", "ASC"]],
    });

    // ✅ Current Meeting Distance
    let legDistanceKm = 0;      // used for arithmetic
    let legDistanceDisplay = "0 m"; // used for saving / response

    // FIX: legs used to be computed CHECK-OUT -> CHECK-OUT (Attendance-In ->
    // this meeting's checkout, or previous meeting's checkout -> this
    // meeting's checkout). A checkout point is captured after however long
    // the rep was stationary at that location, and in practice proved far
    // less reliable than the check-in fix taken right on arrival — one bad
    // checkout GPS fix (e.g. a coarse network-location fallback landing
    // hundreds of km away) silently corrupted that meeting's own leg AND
    // became the "previous point" poisoning the next meeting's leg too.
    // Switched to CHECK-IN -> CHECK-IN instead: punch-in -> this meeting's
    // check-in for the first meeting, previous meeting's check-in -> this
    // meeting's check-in after that — check-in coordinates are already on
    // file the moment a meeting starts, so this needs no change to when the
    // calculation runs (still at checkout), only which stored points it
    // reads. isPlausibleLeg() below still guards against a bad check-in fix
    // the same way it always did.
    // =========================================================
    // ✅ FIRST MEETING
    // =========================================================
    if (previousMeetings.length === 0) {
      if (
        attendance?.latitude_in &&
        attendance?.longitude_in &&
        isExist.latitude_in &&
        isExist.longitude_in
      ) {
        const lat1 = parseFloat(attendance.latitude_in);
        const lon1 = parseFloat(attendance.longitude_in);
        const lat2 = parseFloat(isExist.latitude_in);
        const lon2 = parseFloat(isExist.longitude_in);

        if (!isNaN(lat1) && !isNaN(lon1) && !isNaN(lat2) && !isNaN(lon2)) {
          // saves to DB if >= 1 meter
          const result = await Middleware.getDistance(lat1, lon1, lat2, lon2, isExist.id);
          legDistanceKm = result.km;
          legDistanceDisplay = result.display;

          // GPS sanity check: this leg is Attendance-In -> this meeting's
          // OWN check-in point, so it can't have covered more ground than
          // the elapsed clock time (punch-in -> this meeting's check-in,
          // not its checkout) allows for ordinary road travel. A violation
          // means the check-in coordinate itself is bad — never let a bad
          // GPS fix silently become a paid distance (same philosophy as the
          // "never fake a 0km" rule below).
          const elapsedMs = attendance?.punch_in && isExist.meetingTimeIn
            ? new Date(isExist.meetingTimeIn).getTime() - new Date(attendance.punch_in).getTime()
            : null;
          if (elapsedMs != null && !isPlausibleLeg(legDistanceKm, elapsedMs)) {
            console.warn(
              `EndMeeting: implausible leg distance for meeting ${isExist.id} (Attendance-In -> Meeting-In): ${legDistanceKm} km in ${(elapsedMs / 60000).toFixed(1)} min — flagging instead of saving.`
            );
            legDistanceKm = 0;
            legDistanceDisplay = "GPS unavailable";
          }
        }
      }
    }

    // =========================================================
    // ✅ NEXT MEETINGS
    // =========================================================
    else {
      const lastMeeting = previousMeetings[previousMeetings.length - 1];

      if (
        lastMeeting.latitude_in &&
        lastMeeting.longitude_in &&
        isExist.latitude_in &&
        isExist.longitude_in
      ) {
        const lat1 = parseFloat(lastMeeting.latitude_in);
        const lon1 = parseFloat(lastMeeting.longitude_in);
        const lat2 = parseFloat(isExist.latitude_in);
        const lon2 = parseFloat(isExist.longitude_in);

        if (!isNaN(lat1) && !isNaN(lon1) && !isNaN(lat2) && !isNaN(lon2)) {
          // saves to DB if >= 1 meter
          const result = await Middleware.getDistance(lat1, lon1, lat2, lon2, isExist.id);
          legDistanceKm = result.km;
          legDistanceDisplay = result.display;

          // Same GPS sanity check as above, against the previous meeting's
          // OWN check-in timestamp instead of Attendance-In.
          const elapsedMs = lastMeeting.meetingTimeIn && isExist.meetingTimeIn
            ? new Date(isExist.meetingTimeIn).getTime() - new Date(lastMeeting.meetingTimeIn).getTime()
            : null;
          if (elapsedMs != null && !isPlausibleLeg(legDistanceKm, elapsedMs)) {
            console.warn(
              `EndMeeting: implausible leg distance for meeting ${isExist.id} (previous Meeting-In -> this Meeting-In): ${legDistanceKm} km in ${(elapsedMs / 60000).toFixed(1)} min — flagging instead of saving.`
            );
            legDistanceKm = 0;
            legDistanceDisplay = "GPS unavailable";
          }
        }
      }
    }

    // ✅ Previous Total Distance (sum of previous leg km values)
    const previousTotal = previousMeetings.reduce((sum, m) => {
      const leg = parseFloat(m.legDistance || "0");
      return sum + (isNaN(leg) ? 0 : leg);
    }, 0);

    // ✅ Total Distance
    const totalDistanceKm = previousTotal + legDistanceKm;
    const totalDistanceDisplay =
      totalDistanceKm * 1000 < 1000
        ? `${Math.round(totalDistanceKm * 1000)} m`
        : `${totalDistanceKm.toFixed(3)} km`;

    // ✅ Save Distance
    isExist.legDistance = legDistanceDisplay;
    isExist.totalDistance = totalDistanceDisplay;

    await isExist.save();

    // ✅ Final Response
    createSuccess(
      res,
      "Meeting ended successfully",
      {
        meetingId: isExist.id,
        legDistance: isExist.legDistance,
        totalDistance: isExist.totalDistance,
        meetingOutPhoto: isExist.meetingOutPhoto ?? null,
        meetingOutImages: outImageUrls,
      }
    );
  } catch (error) {
    const errorMessage =
      error instanceof Error
        ? error.message
        : "Something went wrong";

    badRequest(res, errorMessage);
  }
};

export const GetMeetingList = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { page = "1", limit = "10", search = "", status, startDate, endDate, from, to } = req.query;

    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Number(limit) || 10, 50);
    const offset = (pageNum - 1) * limitNum;

    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;

    if (!finalUserId) {
      badRequest(res, "UserId not found");
      return;
    }

    /** ✅ Meeting filter */
    const meetingWhere: any = {
      userId: finalUserId,
    };

    if (status) {
      meetingWhere.status = status;
    }

    /** ✅ Date range filter (scheduledTime) */
    if (startDate && endDate) {
      meetingWhere.scheduledTime = {
        [Op.between]: [
          new Date(startDate + "T00:00:00.000Z"),
          new Date(endDate + "T23:59:59.999Z"),
        ],
      };
    } else if (startDate) {
      meetingWhere.scheduledTime = {
        [Op.gte]: new Date(startDate + "T00:00:00.000Z"),
      };
    } else if (endDate) {
      meetingWhere.scheduledTime = {
        [Op.lte]: new Date(endDate + "T23:59:59.999Z"),
      };
    }

    /** ✅ Search filter (name, email, phone, companyName) */
    if (search) {
      const searchTerm = `%${search}%`;
      meetingWhere[Op.or] = [
        { "$MeetingCompany.person_name$": { [Op.iLike]: searchTerm } },
        { "$MeetingCompany.company_email$": { [Op.iLike]: searchTerm } },
        { "$MeetingCompany.mobile_number$": { [Op.iLike]: searchTerm } },
        { "$MeetingCompany.company_name$": { [Op.iLike]: searchTerm } },
        // The client's own name / mobile (what the lists show as the contact).
        { "$MeetingUser.name$": { [Op.iLike]: searchTerm } },
        { "$MeetingUser.mobile$": { [Op.iLike]: searchTerm } },
      ];
    }

    /** Optional IST day range on when the meeting happened: its start time,
     *  or its planned time if it never started (many meetings are started
     *  without a plan, so scheduledTime alone would miss them). Separate
     *  from startDate/endDate, which keep their existing meaning. */
    const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
    if (typeof from === "string" && typeof to === "string" && ISO_DAY.test(from) && ISO_DAY.test(to)) {
      const range = { [Op.between]: [new Date(`${from}T00:00:00.000+05:30`), new Date(`${to}T23:59:59.999+05:30`)] };
      meetingWhere[Op.and] = [
        ...(meetingWhere[Op.and] || []),
        { [Op.or]: [{ meetingTimeIn: range }, { meetingTimeIn: null, scheduledTime: range }] },
      ];
    }

    /** ✅ Query */
    const { rows, count } = await Meeting.findAndCountAll({
      where: meetingWhere,
      limit: limitNum,
      offset,
      // Newest created first (updatedAt moved an old meeting to the top
      // whenever it was checked out or edited); id breaks ties.
      order: [["createdAt", "DESC"], ["id", "DESC"]],
      distinct: true,
      subQuery: false,

      include: [
        {
          model: MeetingUser, // Meeting.meetingUserId -> MeetingUser.id
          required: false,
        },
        {
          model: MeetingCompany, // Meeting.companyId -> MeetingCompany.id
          required: false,
        },
        {
          model: MeetingImage, // MeetingImage.meetingId -> Meeting.id
          required: false,
        },
      ],
    });

    /** ✅ Flat Pagination Response */
    createSuccess(res, "Meeting list fetched", {
      currentPage: pageNum,
      pageSize: limitNum,
      totalItems: count,
      totalPages: Math.ceil(count / limitNum),
      data: rows,
    });

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const scheduled = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;
    const { meetingId, latitude_in, longitude_in } = req.body || {};
    if (!meetingId) {
      badRequest(res, "meetingId is required");
      return;
    }

    if (!latitude_in && longitude_in) {
      badRequest(res, "latitude_in && longitude_in is required");
      return;
    }
    if ((latitude_in !== undefined && latitude_in !== null) || (longitude_in !== undefined && longitude_in !== null)) {
      if (!isValidCoordinate(latitude_in, longitude_in)) {
        badRequest(res, "Invalid location coordinates");
        return;
      }
    }
    /** ✅ Check meeting exist for this user & active */
    const isExist = await Meeting.findOne({
      where: {
        id: meetingId,
        userId: finalUserId,
        status: "scheduled",
      },
    });
    if (!isExist) {
      badRequest(res, "No scheduled meeting found with this meetingId");
      return;
    }
    // Meeting-in photo (optional, or required per employee — see
    // modules/meeting/meetingPhoto.ts). Checked before anything is saved.
    const inPhotoFile = (req as any).file;
    const { inRequired } = await getMeetingPhotoFlags(Number(finalUserId));
    if (inRequired && !inPhotoFile) {
      badRequest(res, "A meeting-in photo is required. Please take a photo to start the meeting.", PHOTO_REQUIRED_META("in"));
      return;
    }
    /** ✅ Update meeting */
    isExist.status = "in";
    isExist.latitude_in = latitude_in ?? null;
    isExist.longitude_in = longitude_in ?? null;
    isExist.meetingTimeIn = new Date();
    if (inPhotoFile) isExist.meetingInPhoto = photoUrlOf(inPhotoFile);
    await isExist.save();
    createSuccess(res, "Meeting successfully start", isExist);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return;
  }
};

export const Logout = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const { deviceId } = req.body;
    if (!deviceId) {
      badRequest(res, "device ID is missing");
      return;
    }
    // FIX: deviceId came straight from the body and was matched on its own,
    // so any authenticated caller could delete ANOTHER user's device row and
    // silently kill their push notifications. Scope the delete to the
    // caller's own devices — a real logout always passes its own deviceId,
    // so nothing legitimate changes.
    await Device.destroy({ where: { deviceId, userId: Number(userData.userId) } });
    createSuccess(res, "Logged out successfully");
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return;
  }
};

export const getCategory = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const userId = Number(userData?.userId);
    const { page = 1, limit = 100 } = req.query;
    const pageNumber = Number(page);
    const pageLimit = Number(limit);
    const offset = (pageNumber - 1) * pageLimit;

    const allUserIds = await getCompanyOrgUserIds(userData);

    const { count, rows } = await Category.findAndCountAll({
      where: {
        [Op.or]: [
          { adminId: { [Op.in]: allUserIds } },
          { managerId: { [Op.in]: allUserIds } },
        ],
      },
      include: [
        {
          model: SubCategory,
          as: "subCategories",
          required: false,
        },
      ],
      distinct: true,
      limit: pageLimit,
      offset,
    });

    createSuccess(res, "get all category", {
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
    return;
  }
};

// ── Haversine straight-line distance in meters between two lat/lng points ──
// (Used for geofencing — a fast, offline check; unlike the Google
// Distance-Matrix-based getDistance() in middlewear/comman.ts used for
// meeting travel tracking, this doesn't need road distance or an API call.)
// AttendancePunchIn/getDayTypeFromWorkingHours/AttendancePunchOut/
// getTodayAttendance/AttendanceList have moved to src/modules/attendance/ —
// see attendance.controller.ts/service.ts/repository.ts. (Dropped a leftover
// debug console.log of the full userData object while moving AttendanceList.)

export const requestLeave = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;

    const { from_date, to_date, reason } = req.body || {};
    let { leave_type, companyLeaveId } = req.body || {};

    // --------------------
    // ✅ Basic Validation
    // leave_type is only required when companyLeaveId isn't supplied — when
    // it is, the same best-effort name inference the web admin's on-behalf-of
    // request endpoint uses (createLeaveRequest in leave.service.ts) derives
    // it below instead, so mobile clients no longer have to send both.
    // --------------------
    if (!from_date || !to_date || !reason) {
      badRequest(res, "from_date, to_date & reason are required");
      return
    }
    if (!leave_type && !companyLeaveId) {
      badRequest(res, "leave_type or companyLeaveId is required");
      return
    }

    if (leave_type && !VALID_LEAVE_TYPES.includes(leave_type)) {
      badRequest(res, `leave_type must be one of: ${VALID_LEAVE_TYPES.join(", ")}`);
      return
    }

    const from = new Date(from_date);
    const to = new Date(to_date);

    if (isNaN(from.getTime()) || isNaN(to.getTime())) {
      badRequest(res, "Invalid date format");
      return
    }

    if (to < from) {
      badRequest(res, "to_date must be after from_date");
      return
    }

    if (leave_type === "half_day" && from.getTime() !== to.getTime()) {
      badRequest(res, "half_day leave must have from_date equal to to_date");
      return;
    }

    // --------------------
    // ✅ Prevent duplicate leave requests overlapping the same day(s)
    // --------------------
    const existingLeave = await Leave.findOne({
      where: {
        employee_id: finalUserId,
        status: { [Op.in]: ["pending", "approved"] },
        from_date: { [Op.lte]: to },
        to_date: { [Op.gte]: from },
      },
    });

    if (existingLeave) {
      badRequest(res, "You have already applied for leave on this date");
      return
    }

    // --------------------
    // ✅ Leave Balance Validation & Deduction
    // Balance is consumed as soon as leave is requested (not just on approval),
    // and restored if the admin later rejects it. Prefers the dynamic
    // per-company-configured-type balance (companyLeaveId) when the caller
    // supplies one; falls back to the old fixed casual/sick/paid columns for
    // callers that only ever send the leave_type enum (e.g. older clients).
    // --------------------
    let days = countLeaveRequestDays({ leave_type, from_date: from, to_date: to });
    // FIX: was from.getFullYear() (OS-local getter) — from_date is parsed
    // above as a UTC-midnight instant (new Date("YYYY-MM-DD")), so reading
    // its year back out via a server-OS-local getter only matches the IST
    // calendar year the mobile client meant if the server's OS timezone
    // happens to be at/after UTC (true on this Asia/Kolkata dev machine,
    // not guaranteed on the production host — e.g. a host west of UTC would
    // roll a Jan 1st from_date back to the previous year). getISTDateString
    // shifts by the explicit IST offset first, matching the same year this
    // endpoint's balance lookups (and myLeaveBalance) already key off.
    const year = Number(getISTDateString(from).slice(0, 4));
    let typeBalance: any = null;
    let resolvedCompanyLeaveId: number | null = null;
    let chargedDays: number | null = null;

    // Clients that send only leave_type (no companyLeaveId) are checked
    // against the same company-configured balance my-leave-balance shows.
    if (!companyLeaveId && leave_type) {
      const match = await findCompanyLeaveForLegacyType(userData?.companyId, leave_type);
      if (match) companyLeaveId = match.id;
    }

    if (companyLeaveId) {
      const leaveTypeRow = await CompanyLeave.findOne({
        where: { id: Number(companyLeaveId), companyId: userData?.companyId },
      });
      if (!leaveTypeRow) {
        badRequest(res, "companyLeaveId is not a leave type configured for your company");
        return
      }
      resolvedCompanyLeaveId = leaveTypeRow.id;
      if (!leave_type) {
        leave_type = inferLegacyLeaveTypeEnum((leaveTypeRow as any).leaveName);
        days = countLeaveRequestDays({ leave_type, from_date: from, to_date: to });
      }
      // Attendance policy's sandwich / working-days rule (null = all days).
      chargedDays = await resolveChargedDays({
        employeeId: Number(finalUserId), companyId: userData?.companyId, leaveType: leave_type, from, to,
      });
      if (chargedDays !== null) days = chargedDays;

      // Unpaid leave has no paid balance to check against — it's never
      // deducted (see approveLeave in leave.service.ts), so skip resolving/
      // enforcing a balance for it entirely rather than blocking the request
      // on a balance that was never meant to apply to it.
      if (!isUnpaidLeaveType(leaveTypeRow as any, leave_type)) {
        // Same lazy carry-forward resolution used by the admin balance-assign/
        // view endpoints (leave.service.ts) — the first time this employee's
        // balance for this type/year is touched, any unused days from last
        // year roll in (capped at the type's own carryForwardLimit) before the
        // request is checked against it.
        typeBalance = await resolveLeaveTypeBalance(finalUserId, leaveTypeRow as any, year, finalUserId);

        const allocated = (typeBalance as any).allocated || 0;
        const carriedForward = (typeBalance as any).carriedForward || 0;
        const used = (typeBalance as any).used || 0;
        const remaining = allocated + carriedForward - used;

        // Old pending requests saved with only leave_type still hold this
        // type's days, same as my-leave-balance counts them.
        const pendingLeaves = await Leave.findAll({
          where: {
            employee_id: finalUserId,
            status: "pending",
            [Op.or]: [
              { companyLeaveId: resolvedCompanyLeaveId },
              {
                companyLeaveId: null,
                leave_type: { [Op.in]: legacyTypesDrawingFrom(inferLegacyLeaveTypeEnum((leaveTypeRow as any).leaveName)) },
              },
            ],
          },
        });
        const pendingDays = pendingLeaves.reduce((acc, pl: any) => {
          const plYear = Number(getISTDateString(new Date(pl.from_date)).slice(0, 4));
          return plYear === year ? acc + countLeaveRequestDays(pl) : acc;
        }, 0);

        if (remaining - pendingDays < days) {
          badRequest(
            res,
            `Insufficient ${(leaveTypeRow as any).leaveName} balance (requested ${days} day(s), available ${remaining - pendingDays})`
          );
          return;
        }
      }
    } else if (BALANCE_LEAVE_TYPES.includes(leave_type) || leave_type === "half_day") {
      const needed = leave_type === "half_day" ? "casual" : leave_type;
      badRequest(res, `No "${needed}" leave type is configured for your company — send companyLeaveId`);
      return;
    }

    // Half-day (first/second half) / short leave (morning/evening +
    // minutes) detail — same validation and attendance-policy limits as the
    // admin "request on behalf" endpoint (leave.service.ts).
    const partial = await validatePartialLeave(
      Number(finalUserId),
      Number(userData?.companyId),
      leave_type,
      String(from_date).slice(0, 10),
      String(to_date).slice(0, 10),
      req.body
    );

    // --------------------
    // ✅ Create Leave Request
    // --------------------
    const leave = await Leave.create({
      employee_id: finalUserId,
      from_date: from,
      to_date: to,
      reason,
      status: "pending",
      leave_type,
      companyLeaveId: resolvedCompanyLeaveId,
      leaveSession: partial.leaveSession,
      durationMinutes: partial.durationMinutes,
      chargedDays,
    } as any);

    // Note: Balance is NOT permanently deducted while pending.
    // Attendance is NOT inserted while pending.
    // Both occur atomically upon approval.

    // Tell the employee's manager(s) and the company admins.
    notifyLeaveRequested(leave, Number(finalUserId), (userData as any)?.companyId ? Number((userData as any).companyId) : null);
    createSuccess(res, "Leave requested successfully", leave);
  } catch (error: any) {
    badRequest(res, error?.message || "Something went wrong");
  }
};


export const LeaveList = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;

    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    const where: any = {
      employee_id: finalUserId,
    };

    if (req.query.status && req.query.status !== "all") {
      where.status = String(req.query.status).toLowerCase();
    }

    const result = await Leave.findAndCountAll({
      where,
      attributes: ["id", "employee_id", "leave_type", "from_date", "to_date", "reason", "status", "companyLeaveId", "createdAt", "updatedAt"],
      include: [{ model: CompanyLeave, as: "leaveTypeRef", attributes: ["id", "leaveName", "leaveCode", "isPaid"] }],
      limit,
      offset,
      order: [["createdAt", "DESC"]],
    });

    const response = {
      totalRecords: result.count,
      totalPages: Math.ceil(result.count / limit) || 1,
      currentPage: page,
      data: result.rows,
    };

    createSuccess(res, "Leave list", response);

  } catch (error: any) {
    badRequest(res, error?.message || "Something went wrong");
  }
};


export const myLeaveBalance = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;
    // FIX: was new Date().getFullYear() (OS-local getter) — not guaranteed
    // to equal the IST calendar year on the production host. Derived from
    // getISTDateString() instead so a request in the Dec 31/Jan 1 IST-vs-
    // UTC gap can't default to the wrong year's leave balance.
    const year = Number(req.query.year) || Number(getISTDateString().slice(0, 4));
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;

    // Dynamic per-company-configured leave types (Sick Leave, Casual Leave,
    // Comp Off, or any custom type) — same source the web admin's Leave
    // Balances tab and Mark Attendance's leave-type picker already read
    // from. Balance is assigned against THIS system (assignLeaveBalance
    // in modules/leave), so the legacy casual/sick/paid fields below are
    // derived from here too.
    const leaveTypes = callerCompanyId
      ? await CompanyLeave.findAll({ where: { companyId: callerCompanyId }, order: [["leaveName", "ASC"]] })
      : [];

    let leaveTypeBalances: {
      companyLeaveId: number; leaveName: string; leaveCode: string; leavesPerYear: number;
      carryForwardAllowed: boolean; carryForwardLimit: number; isPaid: boolean;
      allocated: number; carriedForward: number; used: number; pending: number; remaining: number; available: number;
    }[] = [];

    const pendingLeaves = await Leave.findAll({
      where: {
        employee_id: finalUserId,
        status: "pending",
      },
    });

    if (leaveTypes.length > 0) {
      const balanceRows = await Promise.all(
        leaveTypes.map((lt: any) => resolveLeaveTypeBalance(finalUserId, lt, year, finalUserId))
      );
      leaveTypeBalances = leaveTypes.map((lt: any, idx: number) => {
        const b = balanceRows[idx] as any;
        const allocated = b?.allocated || 0;
        const carriedForward = b?.carriedForward || 0;
        const used = b?.used || 0;

        const typePendingDays = pendingLeaves
          .filter((pl: any) => {
            const matchesType =
              pl.companyLeaveId === lt.id ||
              (!pl.companyLeaveId && legacyTypesDrawingFrom(inferLegacyLeaveTypeEnum(lt.leaveName)).includes(pl.leave_type));
            const plYear = Number(getISTDateString(new Date(pl.from_date)).slice(0, 4));
            return matchesType && plYear === year;
          })
          .reduce((acc: number, pl: any) => acc + countLeaveRequestDays(pl), 0);

        return {
          companyLeaveId: lt.id,
          leaveName: lt.leaveName,
          leaveCode: lt.leaveCode,
          leavesPerYear: lt.leavesPerYear,
          carryForwardAllowed: !!lt.carryForward,
          carryForwardLimit: lt.carryForwardLimit || 0,
          isPaid: lt.isPaid !== false,
          allocated,
          carriedForward,
          used,
          pending: typePendingDays,
          // Deducted at apply time: pending requests already hold their days,
          // and a rejection releases them again. Same number POST /leave allows.
          remaining: Math.max(0, allocated + carriedForward - used - typePendingDays),
          available: Math.max(0, allocated + carriedForward - used - typePendingDays),
        };
      });
    }

    // Legacy casual/sick/paid fields — kept for older mobile clients that
    // only read these three top-level keys. Matched by name against the
    // company's configured types; 0 when the company has no such type.
    const matchLegacy = (keyword: string) => leaveTypeBalances.find((b) => b.leaveName.toLowerCase().includes(keyword));
    const legacyBucket = (keyword: string) => {
      const match = matchLegacy(keyword);
      return match
        ? { allocated: match.allocated + match.carriedForward, used: match.used, pending: match.pending, remaining: match.remaining, available: match.available }
        : { allocated: 0, used: 0, pending: 0, remaining: 0, available: 0 };
    };

    const legacy = {
      casual: legacyBucket("casual"),
      sick: legacyBucket("sick"),
      paid: legacyBucket("paid"),
    };

    const totalAllocated = leaveTypeBalances.reduce((acc, t) => acc + t.allocated + t.carriedForward, 0);
    const totalUsed = leaveTypeBalances.reduce((acc, t) => acc + t.used, 0);
    const totalPending = leaveTypeBalances.reduce((acc, t) => acc + t.pending, 0);
    const totalAvailable = leaveTypeBalances.reduce((acc, t) => acc + t.available, 0);

    const summary = {
      available: totalAvailable,
      used: totalUsed,
      pending: totalPending,
      totalAllowed: totalAllocated,
    };

    createSuccess(res, "Leave balance fetched successfully", {
      year,
      ...legacy,
      summary,
      // NEW — the full per-type breakdown, additive alongside the legacy
      // fields above so existing clients keep working unchanged.
      leaveTypes: leaveTypeBalances,
    });
  } catch (error: any) {
    badRequest(res, error?.message || "Something went wrong");
  }
};



// ============================================================
// authorizeCreateExpense — dedicated role gate for POST create routes.
//
// Same shape as authorizeCreateRegularization (attendanceRegularization.
// controller.ts): admin/super_admin review and approve team expense claims
// but never submit their own — only manager (and employee, elsewhere)
// create expense claims. This used to be governed purely by
// checkPermission("expense", "create"), so a company that had granted an
// admin account that permission (e.g. copied from another role's template)
// could let that admin submit "their own" expense claims — a shape the
// approval chain (admin/super_admin review) isn't designed to catch, since
// nobody sits above admin to approve it. This is a hard, non-configurable
// role rule enforced here rather than via checkPermission.
// ============================================================
export const authorizeCreateExpense = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<any> => {
  const userData = req.userData as JwtPayload;
  const role = (userData as any)?.role as string | undefined;

  if (role === "admin" || role === "super_admin") {
    return res.status(403).json({
      success: false,
      message:
        "Admins cannot submit their own expense claims. Admins review and approve team expense claims instead.",
    });
  }

  return checkPermission("expense", "create")(req, res, next);
};

export const CreateExpense = async (req: Request, res: Response) => {
  const transaction = await sequelize.transaction();
  try {
    const userId = (req as any).userData?.userId;

    let expenses: any = req.body.expenses || req.body;

    if (typeof expenses === "string") {
      expenses = JSON.parse(expenses);
    }

    if (!Array.isArray(expenses)) {
      if (typeof expenses === "object" && expenses !== null && (expenses.amount !== undefined || expenses.total_amount !== undefined || expenses.title !== undefined)) {
        expenses = [expenses];
      } else {
        throw new Error("Expenses must be an array");
      }
    }

    const files = req.files as Express.MulterS3.File[];

    const imageMap: Record<number, string[]> = {};

    if (files && files.length > 0) {
      files.forEach((file) => {
        const fileUrl = file.location || (file as any).path || (file as any).filename;
        const match = file.fieldname.match(/expenses\[(\d+)\]\[billImage\]/);

        if (match) {
          const index = Number(match[1]);

          if (!imageMap[index]) {
            imageMap[index] = [];
          }

          imageMap[index].push(fileUrl);
        } else if (file.fieldname === "billImage" || file.fieldname === "image" || file.fieldname === "file") {
          if (!imageMap[0]) {
            imageMap[0] = [];
          }
          imageMap[0].push(fileUrl);
        }
      });
    }

    const createdExpenses = [];

    for (let i = 0; i < expenses.length; i++) {
      const item = expenses[i];

      if (item.startDate || item.endDate) {
        if (!item.startDate || !item.endDate) {
          throw new Error("startDate and endDate are both required for a travel-range expense");
        }
        if (String(item.endDate) < String(item.startDate)) {
          throw new Error("endDate must be on or after startDate");
        }
      }
      if (item.totalDistance !== undefined && item.totalDistance !== null && item.totalDistance !== "" && Number.isNaN(Number(item.totalDistance))) {
        throw new Error("totalDistance must be a number");
      }

      if (item.category === DAILY_TRAVEL_EXPENSE_CATEGORY) {
        const claimDate = String(item.date || "").slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(claimDate)) {
          throw new Error("Select the travel date to claim");
        }
        const alreadyClaimed = await Expense.findOne({
          where: {
            userId,
            category: DAILY_TRAVEL_EXPENSE_CATEGORY,
            date: claimDate,
            approvedByAdmin: { [Op.ne]: "rejected" },
            approvedBySuperAdmin: { [Op.ne]: "rejected" },
          },
          transaction,
        });
        if (alreadyClaimed) {
          throw new Error(`Daily travel for ${claimDate} has already been claimed`);
        }
        const callerCompanyId = (req as any).userData?.companyId ? Number((req as any).userData.companyId) : null;
        const summary: any = await getSalesPersonTravelSummary(Number(userId), claimDate, callerCompanyId);
        // Only a final travel day can be claimed (see getSalesPersonTravelSummary:
        // vehicleAllowance is null until the day's distance is final).
        const travelStatus = String(summary?.distanceCalculationStatus || "");
        if (travelStatus === "in_progress") {
          throw new Error(`Punch out first — travel for ${claimDate} is still in progress`);
        }
        if (travelStatus === "partial") {
          throw new Error(`Travel for ${claimDate} is waiting for admin approval (punch-out location missing)`);
        }
        if (travelStatus === "not_calculated" || travelStatus === "failed") {
          throw new Error(`Travel for ${claimDate} hasn't been calculated yet — ask your admin to recalculate it`);
        }
        const allowance = Number(summary?.vehicleAllowance) || 0;
        if (allowance <= 0) {
          throw new Error(`No travel allowance to claim for ${claimDate}`);
        }
        item.amount = String(allowance);
        item.total_amount = String(allowance);
        item.date = claimDate;
        item.totalDistance = Number(summary?.totalDistanceKm) || 0;
      }

      const expense = await Expense.create(
        {
          userId,
          title: item.title,
          total_amount: item.total_amount || item.amount,
          amount: item.amount || item.total_amount,
          date: item.date || new Date().toISOString().split("T")[0],
          category: item.category,
          description: item.description,
          location: item.location,
          startDate: item.startDate || null,
          endDate: item.endDate || null,
          totalDistance: item.totalDistance !== undefined && item.totalDistance !== null && item.totalDistance !== "" ? Number(item.totalDistance) : null
        },
        { transaction }
      );

      const images = imageMap[i] || [];

      if (images.length > 0) {
        const payload = images.map((url) => ({
          expenseId: expense.id,
          imageUrl: url
        }));

        await ExpenseImage.bulkCreate(payload, { transaction });
      }

      createdExpenses.push(expense);
    }

    await transaction.commit();

    res.status(201).json({
      success: true,
      message: "Expenses created successfully",
      data: createdExpenses
    });

  } catch (error) {

    await transaction.rollback();

    console.error("============= CREATE EXPENSE ERROR =============");
    console.error(error);
    console.error("================================================");

    res.status(400).json({
      success: false,
      message: "Failed to create expenses",
      error: error instanceof Error ? error.message : error
    });
  }
};




export const GetExpense = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;

    if (!finalUserId) {
      badRequest(res, "Invalid user");
      return;
    }

    // Role-based scope, same endpoint: a manager reviewing their team's
    // expenses (to approve them) is "the manager's functionality" for this
    // route — delegate to the team-scoped handler (identical to
    // /admin/get-expense) instead of duplicating that query here. Every
    // other caller (employee) falls through to the original self-only
    // behavior below, unchanged.
    if (userData.role === "manager") {
      await AdminController.GetExpense(req, res);
      return;
    }

    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    const result = await Expense.findAndCountAll({
      where: {
        userId: finalUserId,
      },
      limit,
      offset,
      // Newest first; id breaks createdAt ties.
      order: [["createdAt", "DESC"], ["id", "DESC"]],
      include: [
        {
          model: ExpenseImage,
          as: "images",
        },
      ],
      distinct: true,
    });

    const response = {
      totalRecords: result.count,
      totalPages: Math.ceil(result.count / limit),
      currentPage: page,
      data: result.rows,
    };

    createSuccess(res, "Expense list", response);
  } catch (error) {
    console.error("Error in GetExpense:", error);
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return;
  }
};

export const ReFressToken = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }

    const user = await User.findByPk(userData.userId);
    if (!user) {
      badRequest(res, "User not found");
      return;
    }
    // FIX: this used to omit companyId entirely, so every refresh silently
    // dropped it from the new token — breaking company-scoped REST endpoints
    // and (worse) throwing inside the task socket handler, which does
    // Number(companyId) on it unconditionally. Carry it forward from the
    // token being refreshed; for a session whose token already lost it
    // (already deployed instances of this bug), fall back to the user's
    // lastLoginCompanyId so it self-heals on next refresh instead of staying
    // broken until the next full login.
    const carriedCompanyId =
      (userData as any)?.companyId ?? (user.getDataValue("lastLoginCompanyId") as number | null) ?? null;
    const { accessToken, refreshToken } = Middleware.CreateToken(
      String(user.getDataValue("id")),
      String(user.getDataValue("role")),
      carriedCompanyId,
      "mobile", // /api/refreshtoken is the mobile app's refresh (see shared/attendanceAccess)
      // Keep the login device on the refreshed token (device gate reads it).
      { deviceId: (userData as any)?.did, deviceName: (userData as any)?.dn, deviceType: (userData as any)?.dt }
    );

    // FIX: no longer persisted (see Login) — this endpoint is now read-only,
    // so the legacy GET form no longer changes server state.
    createSuccess(res, "Login successful", {
      token: accessToken,
      refreshToken: refreshToken,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const UpdatePassword = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const { oldPassword, newPassword } = req.body || {};
    if (!oldPassword || !newPassword) {
      badRequest(res, "Please provide old password and new password");
      return;
    }

    if (oldPassword === newPassword) {
      badRequest(res, "New password must be different from the old password");
      return;
    }

    // ✅ Fetch user
    const user = await Middleware.getById(User, Number(userData.userId));
    if (!user) {
      badRequest(res, "User not found");
      return;
    }

    // ✅ Now TypeScript knows `user` is not null
    const isPasswordValid = await bcrypt.compare(
      oldPassword,
      user.get("password") as string
    );

    if (!isPasswordValid) {
      badRequest(res, "Old password is incorrect");
      return;
    }

    user.set("password", newPassword);
    await user.save();

    createSuccess(res, "Password updated successfully");
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
    return;
  }
};


// ✅ Generates a serial 10-digit quotation number (e.g. 0000000001)
const generateQuotationNumber = (): string => {
  const timestamp = Date.now().toString().slice(-6); // last 6 digits
  const random = Math.floor(Math.random() * 10000); // 4 digit random
  return `${timestamp}${String(random).padStart(4, "0")}`;
};

export const getQuotationPdf = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;

    req.body.name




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
      } catch (_) { }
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
      const qty = Number(item.quantity || item.qty || 1);
      const rate = Number(item.rate || 0);
      const discPct = Number(item.discount || item.discountPercent || 0);
      const gstPct = Number(item.gst || item.gstPercent || 0);
      // Services → rate is amount for one unit; Items → qty × rate
      const itemTotal = isService ? rate : qty * rate;
      const discAmt = (itemTotal * discPct) / 100;
      const taxable = itemTotal - discAmt;
      const gstAmt = (taxable * gstPct) / 100;
      return { itemTotal, discAmt, taxable, gstAmt };
    });

    // Step 2: Aggregate summary from item-level values
    const subtotal = itemCalcs.reduce((s: number, i: any) => s + i.itemTotal, 0);
    const totalDiscount = itemCalcs.reduce((s: number, i: any) => s + i.discAmt, 0);
    const taxableAmount = subtotal - totalDiscount;
    const totalGST = itemCalcs.reduce((s: number, i: any) => s + i.gstAmt, 0);
    const finalAmount = taxableAmount + totalGST;

    // Step 3: CGST / SGST / IGST split
    const gstRate = Number(data.gstRate || 0);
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
    const pdfDir = path.join(__dirname, "../../../uploads/pdf");
    const pdfFilePath = path.join(pdfDir, pdfFileName);

    if (!fs.existsSync(pdfDir)) fs.mkdirSync(pdfDir, { recursive: true });
    fs.writeFileSync(pdfFilePath, pdfBuffer);

    // ✅ Build public download URL
    const baseUrl = `${req.protocol}://${req.get("host")}`;
    const pdfUrl = `/uploads/pdf/${pdfFileName}`;

    // ✅ Return JSON with download link
    res.status(200).json({
      success: true,
      message: "Quotation PDF generated successfully",
      data: {
        quotationNumber,
        pdfUrl,
        summary: {
          subtotal: +subtotal.toFixed(2),
          discount: +discount.toFixed(2),
          taxableAmount: +taxableAmount.toFixed(2),
          cgst: +cgst.toFixed(2),
          sgst: +sgst.toFixed(2),
          igst: +igst.toFixed(2),
          totalGST: +totalGST.toFixed(2),
          finalAmount: +finalAmount.toFixed(2)
        }
      }
    });

  } catch (error) {
    res.status(400).json({ error: "Something went wrong" });
  }
};

export const addQuotation = async (req: Request, res: Response): Promise<void> => {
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
    //   badRequest(res, "Reference number is required");
    //   return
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
    //   badRequest(res, "Quotation already exists with this reference number");
    //   return
    // }

    const quotationNumber = await generateQuotationNumber();

    // FIX: the mobile app does not send companyId, so its orders were saved
    // with company 0 and never matched the company's reports or sales
    // targets. Use the company sent (if any), else the caller's own company
    // (login token, else worked out from the user like at login).
    const orderCompanyId =
      Number(data.companyId) > 0 ? Number(data.companyId)
      : Number((userData as any).companyId) > 0 ? Number((userData as any).companyId)
      : (await resolveUserCompanyId(Number(userData.userId))) ?? 0;

    // ✅ Create quotation
    // Same transaction as its stock effect: creating a sale order takes the
    // stock of its stock-tracked items (modules/inventory), or nothing is
    // saved — same as /admin/addquotation.
    const actor = { userId: Number(userData.userId), role: String(userData.role) };
    const quotation = await sequelize.transaction(async (transaction) => {
      const created = await Quotations.create({
        userId: Number(userData.userId),
        quotationNumber: quotationNumber,
        companyId: orderCompanyId,
        customerName: data.customerName,
        referenceNumber: data.referenceNumber,
        quotation: data,
        isConsumed: false,
        guid: data.guid || null,
        alterid: data.alterid || null,
        status: "draft",
        gstNumber: data.gstNumber || null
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
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);

  }
};







export const getQuotationPdfList = async (req: Request, res: Response) => {
  try {
    const userData = req.userData as JwtPayload;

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

    const ownstate = String(req.query.ownstate || "").toLowerCase();
    const clientState = String(req.query.clientState || "").toLowerCase();
    const startDate = req.query.startDate as string;
    const endDate = req.query.endDate as string;
    // ✅ Validate status
    const allowedStatus = ["draft", "accepted", "rejected", "cancelled"];
    if (status && !allowedStatus.includes(status)) {
      return badRequest(res, "Invalid status value");
    }

    // const allUserIds = await Middleware.getAllSubordinateIds(Number(userData.userId));
    // ✅ Base where condition
    // let whereCondition: any = {
    //   userId: {
    //     [Op.in]: userData.userId
    //   },
    //   status: {
    //     [Op.notIn]: ["cancelled", "deleted"]
    //   }
    // };

    // Cancelled orders stay in the list (shown with a "Cancelled" badge and
    // filterable in the app) so a cancel is visible; only deleted are hidden.
    const whereCondition: any = {
      userId: userData.userId,
      status: {
        [Op.notIn]: ["deleted"],
      },
    };


    // ✅ Status filter
    if (status) {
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

    if (startDate && endDate) {
      whereCondition.createdAt = {
        [Op.between]: [
          new Date(startDate + "T00:00:00.000Z"),
          new Date(endDate + "T23:59:59.999Z"),
        ],
      };
    } else if (startDate) {
      whereCondition.createdAt = {
        [Op.gte]: new Date(startDate + "T00:00:00.000Z"),
      };
    } else if (endDate) {
      whereCondition.createdAt = {
        [Op.lte]: new Date(endDate + "T23:59:59.999Z"),
      };
    }

    // ✅ Query
    const { count, rows } = await Quotations.findAndCountAll({
      where: whereCondition,
      order: [["createdAt", "DESC"]],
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



// GET /api/downloadquotationpdf/:id — mobile/self-service counterpart of
// /admin/downloadquotationpdf/:id. FIX: this copy had everything after the
// quotation lookup commented out, so it never sent a response and every
// request for an existing id hung until the client timed out. It now uses
// the same (ownership-checked) implementation as the admin route.
export const downloadQuotationPdf = (req: Request, res: Response) =>
  AdminController.downloadQuotationPdf(req as any, res as any);


export const getSubCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!id) {
      badRequest(res, "Category id is required");
      return;
    }

    const userData = req.userData as JwtPayload;

    const allUserIds = await getCompanyOrgUserIds(userData);

    const subCategory = await SubCategory.findAll({
      where: {
        CategoryId: id,
        [Op.or]: [
          { adminId: { [Op.in]: allUserIds } },
          { managerId: { [Op.in]: allUserIds } },
        ],
      },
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



export const updateQuotation = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};
    if (!id) {
      badRequest(res, "Quotation id is required");
      return;
    }
    // Status change + its inventory effect (modules/inventory) in one
    // transaction, with the order row locked — same as /admin/updatequotation.
    const userData = req.userData as JwtPayload;
    const actor = { userId: Number(userData?.userId), role: String(userData?.role) };
    const found = await sequelize.transaction(async (transaction) => {
      const quotationData = await Quotations.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!quotationData) return false;
      await InventoryService.assertCanChangeSaleOrder(actor, Number((quotationData as any).userId));
      const previousStatus = quotationData.status;
      // A manual cancel (not the Tally sync, which sends the Tally guid) is
      // refused for a Tally-connected company — cancel it in Tally instead.
      if (status === "cancelled" && previousStatus !== "cancelled" && req.body.guid === undefined) {
        await assertCancelAllowedForCompany(orderCompanyOf(quotationData) ?? (userData as any)?.companyId);
      }
      quotationData.status = status;
      // FIX: guid/alterid (the Tally link) were overwritten with null whenever
      // the caller sent only a status — e.g. the web "Accept" action — which
      // silently cut the quotation's tie to Tally. Only update them when the
      // caller actually sends them (the Tally sync always does).
      if (req.body.guid !== undefined) quotationData.guid = req.body.guid || null;
      if (req.body.alterid !== undefined) quotationData.alterid = req.body.alterid || null;
      await InventoryService.applySaleOrderStock(quotationData, previousStatus, status, actor, transaction);
      await quotationData.save({ transaction });
      return true;
    });
    if (!found) {
      badRequest(res, "Quotation not found");
      return;
    }
    createSuccess(res, "Quotation updated successfully");
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    if (error instanceof ServiceError && error.status === 403) {
      forbidden(res, errorMessage);
      return;
    }
    badRequest(res, errorMessage, error instanceof ServiceError ? error.meta ?? {} : {});
  }
}


export const getCompany = async (req: Request, res: Response) => {
  try {
    const {
      page = "1",
      limit = "10",
      search = "",
      companyName,
      city,
      state,
    } = req.query;

    const pageNumber = Math.max(1, Number(page) || 1);
    const pageSize = Math.min(Math.max(1, Number(limit) || 10), 50); // safety limit
    const offset = (pageNumber - 1) * pageSize;

    // ✅ Dynamic where condition
    const whereCondition: any = {};

    // FIX: this listed every company in the system (all tenants, bank
    // details included) to any authenticated user/manager/employee. Scope it
    // to the companies the caller actually belongs to.
    const userData = req.userData as JwtPayload;
    const accessibleIds = await getAccessibleCompanyIds(Number(userData.userId), userData.role, userData.companyId);
    if (accessibleIds) whereCondition.id = { [Op.in]: accessibleIds };

    // 🔍 Global search
    if (search) {
      whereCondition[Op.or] = [
        { companyName: { [Op.like]: `%${search}%` } },
        { city: { [Op.like]: `%${search}%` } },
        { state: { [Op.like]: `%${search}%` } },
      ];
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

    // ✅ Query with count
    const { rows, count } = await Company.findAndCountAll({
      where: whereCondition,
      limit: pageSize,
      offset,
      order: [["createdAt", "DESC"]],
    });

    // ✅ Response
    createSuccess(res, "Company list fetched successfully", {
      total: count,
      currentPage: pageNumber,
      totalPages: Math.ceil(count / pageSize),
      data: userData.role === "employee" ? rows.map(stripCompanyBankFields) : rows,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const getCompanyDetails = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!id || isNaN(Number(id))) {
      badRequest(res, "A valid company id is required");
      return;
    }

    // FIX: any company's full record (bank details included) was readable by
    // id regardless of whether the caller had anything to do with it.
    const userData = req.userData as JwtPayload;
    const accessibleIds = await getAccessibleCompanyIds(Number(userData.userId), userData.role, userData.companyId);
    if (accessibleIds && !accessibleIds.includes(Number(id))) {
      forbidden(res, "You do not have access to this company");
      return;
    }

    const company = await Company.findByPk(id, {
      include: [
        {
          model: Branch,
          as: "branches"
        },
        {
          model: Department,
          as: "departments"
        },
        {
          model: Holiday,
          as: "holidays"
        },
        {
          model: Shift,
          as: "shifts"
        },
        {
          model: CompanyLeave,
          as: "companyLeaves"
        }
      ]
    });
    if (!company) {
      badRequest(res, "Company not found");
      return;
    }
    createSuccess(
      res,
      "Company details fetched successfully",
      userData.role === "employee" ? stripCompanyBankFields(company) : company
    );

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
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
//         badRequest(res, "Each item must have itemName, quantity, and rate");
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

//       const quotationData = quotationRecord.quotation;

//       if (!quotationData?.items || !Array.isArray(quotationData.items)) {
//         throw new Error("Invalid quotation items");
//       }

//       // 🧠 Update quantities with consumed tracking
//       const updatedItems = quotationData.items.map((qItem: any) => {
//         const invItem = data.items.find(
//           (i: any) => String(i.index) === String(qItem.index)
//         );

//         const baseQuantity = Number(qItem.quantity);
//         const alreadyConsumed = Number(qItem.consumedQuantity || 0);

//         // If no invoice item → just recalculate remaining
//         if (!invItem) {
//           return {
//             ...qItem,
//             consumedQuantity: alreadyConsumed,
//             remainingQuantity: baseQuantity - alreadyConsumed,
//           };
//         }

//         const newConsume = Number(invItem.quantity);
//         const totalConsumed = alreadyConsumed + newConsume;

//         if (totalConsumed > baseQuantity) {
//           throw new Error(
//             `Invoice quantity exceeds quotation for item: ${qItem.itemName}`
//           );
//         }

//         return {
//           ...qItem,
//           consumedQuantity: totalConsumed,
//           remainingQuantity: baseQuantity - totalConsumed,
//         };
//       });

//       // ✅ Save updated quotation
//       quotationRecord.set("quotation", {
//         ...quotationData,
//         items: updatedItems,
//       });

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
//       items: data.items, // store invoice items separately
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


export const addInvoice = async (
  req: Request,
  res: Response
): Promise<void> => {
  const transaction = await sequelize.transaction();

  try {
    const userData = req.userData as JwtPayload;

    // 🔒 Auth validation
    if (!userData?.userId) {
      await transaction.rollback();
      badRequest(res, "Unauthorized request");
      return;
    }

    const data = req.body;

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
        badRequest(res, "Item index is required for quotation mapping");
        return;
      }

      if (Number(item.quantity) <= 0) {
        await transaction.rollback();
        badRequest(res, "Item quantity must be greater than 0");
        return;
      }
    }

    // 🧩 Extract fields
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

    // ============================
    // 🔁 HANDLE QUOTATION UPDATE
    // ============================
    if (quotationId) {
      quotationRecord = await Quotations.findOne({
        where: { id: Number(quotationId) },
        transaction,
        lock: transaction.LOCK.UPDATE, // 🔒 prevent race condition
      });

      if (!quotationRecord) {
        throw new Error("Quotation not found");
      }

      // 🚫 Prevent invoicing if already consumed
      if (quotationRecord.isConsumed) {
        throw new Error("Quotation already fully consumed");
      }

      const quotationData = quotationRecord.quotation;

      if (!quotationData?.items || !Array.isArray(quotationData.items)) {
        throw new Error("Invalid quotation items");
      }

      // 🧠 Update quantities
      const updatedItems = quotationData.items.map((qItem: any) => {
        const invItem = data.items.find(
          (i: any) => String(i.index) === String(qItem.index)
        );

        const baseQuantity = Number(qItem.quantity);
        const alreadyConsumed = Number(qItem.consumedQuantity || 0);

        // If no invoice item → just recalc remaining
        if (!invItem) {
          const remaining = baseQuantity - alreadyConsumed;

          return {
            ...qItem,
            consumedQuantity: alreadyConsumed,
            remainingQuantity: remaining,
          };
        }

        const newConsume = Number(invItem.quantity);
        const totalConsumed = alreadyConsumed + newConsume;

        if (totalConsumed > baseQuantity) {
          throw new Error(
            `Invoice quantity exceeds quotation for item: ${qItem.itemName}`
          );
        }

        const remaining = baseQuantity - totalConsumed;

        return {
          ...qItem,
          consumedQuantity: totalConsumed,
          remainingQuantity: remaining,
        };
      });

      // ✅ Check if all items fully consumed
      const isQuotationConsumed =
        updatedItems.length > 0 &&
        updatedItems.every(
          (item: any) => Number(item.remainingQuantity) === 0
        );

      // ✅ Save quotation JSON + flag
      quotationRecord.set("quotation", {
        ...quotationData,
        items: updatedItems,
      });

      quotationRecord.set("isConsumed", isQuotationConsumed);

      quotationRecord.changed("quotation", true);

      await quotationRecord.save({ transaction });
    }

    // ============================
    // 🧾 CREATE INVOICE
    // ============================
    const invoicePayload = {
      userId: userData.userId,
      companyId: userData.companyId || 0,
      invoiceNumber: tallyInvoiceNumber,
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

    // ✅ Commit transaction
    await transaction.commit();

    createSuccess(res, "Invoice added successfully", invoiceData);
  } catch (error) {
    await transaction.rollback();

    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";

    badRequest(res, errorMessage);
  }
};


export const getInvoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    const { page = "1", limit = "10", search = "", status, companyName, city, state, startDate,  // ✅ new
      endDate } = req.query;

    const pageNumber = Number(page);
    const pageSize = Math.min(Number(limit), 50); // safety limit
    const offset = (pageNumber - 1) * pageSize;


    // Anchored at the company's admin(s) so all siblings are included, but
    // limited to THIS company (see getCompanyOrgUserIds).
    const allUserIds = await getCompanyOrgUserIds(userData);

    // console.log(">>>>>>>>>>>>>allUserIds>",allUserIds)

    // Drafts are gated separately via proformainvoice:view — a user with only
    // invoice:view should not see draft-status invoices in the list.
    const canViewDraft = await userHasPermission(
      Number(userData.userId),
      (userData as any).role,
      "proformainvoice",
      "view"
    );

    // ✅ Dynamic where condition
    // const whereCondition: any = {
    //   userId: {
    //     [Op.in]: userData.userId
    //   },
    //   status: {
    //     [Op.notIn]: ["cancelled", "deleted"]
    //   }
    // };

    const whereCondition: any = {
      userId: {
        [Op.in]: allUserIds
      },
      status: {
        [Op.notIn]: ["cancelled", "deleted"],
      },
    };

    // 🔍 Global search
    if (search) {
      whereCondition[Op.or] = [
        { companyName: { [Op.like]: `%${search}%` } },
        { city: { [Op.like]: `%${search}%` } },
        { state: { [Op.like]: `%${search}%` } },
      ];
    }

    if (status) {
      // Without proformainvoice:view, an explicit ?status=draft should return nothing.
      whereCondition.status = (!canViewDraft && status === "draft")
        ? { [Op.in]: [] }
        : status;
    }

    if (!status) {
      whereCondition.status = {
        [Op.in]: canViewDraft ? ["draft", "imported"] : ["imported"]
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

    if (startDate && endDate) {
      whereCondition.createdAt = {
        [Op.between]: [
          new Date(startDate as string),
          new Date(endDate as string),
        ],
      };
    } else if (startDate) {
      whereCondition.createdAt = {
        [Op.gte]: new Date(startDate as string),
      };
    } else if (endDate) {
      whereCondition.createdAt = {
        [Op.lte]: new Date(endDate as string),
      };
    }

    const invoiceData = await Invoices.findAll({
      where: whereCondition,
      limit: pageSize,
      offset: offset,
      order: [["createdAt", "DESC"]],
    });
    createSuccess(res, "Invoice list fetched successfully", invoiceData);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
}



// export const quotationToInvoice = async(req:Request,res:Response):Promise<void>=>{
//   try{
//     const userData = req.userData as JwtPayload;
//     if(!userData || !userData.userId){
//       badRequest(res, "Unauthorized request");
//       return;
//     }
//     const {id} = req.params;
//     if(!id){
//       badRequest(res, "Quotation id is required");
//       return;
//     }
//     const quotationData = await Quotations.findByPk(id);
//     if(!quotationData){
//       badRequest(res, "Quotation not found");
//       return;
//     }
//     const invoicePayload: any = {
//       userId: userData.userId,
//       companyId: userData.companyId || 0,
//       invoiceNumber: quotationData.quotationNumber,
//       customerName: quotationData.customerName,
//       status: quotationData.status,
//       quotationNumber: quotationData.quotationNumber,
//       quotationDate: quotationData.quotationDate,
//       dueDate: quotationData.dueDate,
//       invoice: quotationData.invoice,
//     };
//     const invoiceData = await Invoices.create(invoicePayload);
//     createSuccess(res, "Invoice added successfully", invoiceData);
//   }catch(error){
//     const errorMessage =
//       error instanceof Error ? error.message : "Something went wrong";
//     badRequest(res, errorMessage);
//   }
// }


export const recordSale = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    const data = req.body;
    if (!data.customerName) {
      badRequest(res, "Customer name is required");
      return;
    }
    if (!data.productDescription) {
      badRequest(res, "Product description is required");
      return;
    }
    if (!data.saleAmount) {
      badRequest(res, "Sale amount is required");
      return;
    }
    const recordSalePayload: any = {
      userId: userData.userId,
      companyId: data.companyId || 0,
      customerName: data.customerName,
      productDescription: data.productDescription,
      saleAmount: data.saleAmount,
      remarks: data.remarks,
      paymentReceived: data.paymentReceived,
    };
    const recordSaleData = await RecordSales.create(recordSalePayload);
    createSuccess(res, "Record sale added successfully", recordSaleData);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
}

export const getRecordSale = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    // Company isolation — this list is already self-scoped, but a user who
    // belongs to more than one company would otherwise carry their own
    // record-sales from one company into the other after switching. Scope
    // by the row's own companyId, failing OPEN for rows whose company is
    // unknown so nothing existing is hidden (same convention as
    // getCompanyScopedChildUserIds / the quotation+invoice lists).
    //
    // NOTE: unlike quotations/invoices (which the Tally sync stamps with a
    // real companyId), recordSale's own create path writes
    // `companyId: data.companyId || 0` — so 0, not NULL, is this table's
    // "no company" sentinel. Both must count as unknown here, otherwise
    // every legacy row would silently disappear from the list.
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    const recordSaleWhere: any = { userId: userData.userId };
    if (callerCompanyId) {
      recordSaleWhere.companyId = { [Op.or]: [callerCompanyId, null, 0] };
    }

    const recordSaleData = await RecordSales.findAll({ where: recordSaleWhere });
    createSuccess(res, "Record sale list fetched successfully", recordSaleData);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
}

// FIX: get/update/delete by id previously loaded ANY record sale with
// findByPk — any logged-in user/manager/employee could read, overwrite or
// delete anyone's record, and an update also silently re-assigned the row
// to the caller. Scoped to the caller's own records, the same rule as the
// GET /api/getrecordsale list; another user's id is reported as not found.
const findOwnRecordSale = async (req: Request, userData: JwtPayload) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  return RecordSales.findOne({ where: { id, userId: Number(userData.userId) } });
};

export const getRecordSaleById = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    const recordSaleData = await findOwnRecordSale(req, userData);
    if (!recordSaleData) {
      badRequest(res, "Record sale not found");
      return;
    }
    createSuccess(res, "Record sale fetched successfully", recordSaleData);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
}

export const updateRecordSale = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    const recordSaleData = await findOwnRecordSale(req, userData);
    if (!recordSaleData) {
      badRequest(res, "Record sale not found");
      return;
    }
    const data = req.body;
    if (!data.customerName) {
      badRequest(res, "Customer name is required");
      return;
    }
    if (!data.productDescription) {
      badRequest(res, "Product description is required");
      return;
    }
    if (!data.saleAmount) {
      badRequest(res, "Sale amount is required");
      return;
    }
    // Owner (userId) and companyId are left as they are — an edit is not a
    // transfer of the record.
    const recordSalePayload: any = {
      customerName: data.customerName,
      productDescription: data.productDescription,
      saleAmount: data.saleAmount,
      remarks: data.remarks,
      paymentReceived: data.paymentReceived,
    };
    const updateResult = await RecordSales.update(recordSalePayload, {
      where: { id: recordSaleData.get("id"), userId: Number(userData.userId) },
    });
    createSuccess(res, "Record sale updated successfully", updateResult);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
}

export const deleteRecordSale = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    if (!userData || !userData.userId) {
      badRequest(res, "Unauthorized request");
      return;
    }
    const recordSaleData = await findOwnRecordSale(req, userData);
    if (!recordSaleData) {
      badRequest(res, "Record sale not found");
      return;
    }
    const deleteResult = await RecordSales.destroy({
      where: { id: recordSaleData.get("id"), userId: Number(userData.userId) },
    });
    createSuccess(res, "Record sale deleted successfully", deleteResult);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
}




export const getTallyReport = async (req: Request, res: Response): Promise<void> => {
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
      status,
      customerName,
      referenceNo,
      date,
      startDate,
      endDate,
    } = req.query;

    const pageNumber = Math.max(Number(page) || 1, 1);
    const pageSize = Math.min(Number(limit) || 10, 50);
    const offset = (pageNumber - 1) * pageSize;

    // ==============================
    // 🔼 STEP 1: FIND PARENT & ROOT
    // ==============================
    const allUserIds = await getCompanyOrgUserIds(userData);
    // ==============================
    // ✅ STEP 2: FILTERS
    // ==============================
    const andConditions: any[] = [
      { userId: { [Op.in]: allUserIds } },
    ];

    // 🔍 Search
    if (search) {
      andConditions.push({
        [Op.or]: [
          { customerName: { [Op.like]: `%${search}%` } },
          { referenceNo: { [Op.like]: `%${search}%` } },
        ],
      });
    }

    // 🎯 Status
    if (status) {
      const statusArray = Array.isArray(status)
        ? status.map((s) => String(s))
        : typeof status === "string"
          ? status.split(",").map((s) => s.trim())
          : [String(status)];

      andConditions.push({
        status: { [Op.in]: statusArray },
      });
    }

    // 🎯 Specific Filters
    if (customerName) {
      andConditions.push({
        customerName: { [Op.like]: `%${customerName}%` },
      });
    }

    if (referenceNo) {
      andConditions.push({
        referenceNo: { [Op.like]: `%${referenceNo}%` },
      });
    }

    if (date) {
      andConditions.push({
        date: { [Op.like]: `%${date}%` },
      });
    }

    // 📅 Date filter
    if (startDate && endDate) {
      andConditions.push({
        createdAt: {
          [Op.between]: [
            new Date(startDate as string),
            new Date(endDate as string),
          ],
        },
      });
    } else if (startDate) {
      andConditions.push({
        createdAt: {
          [Op.gte]: new Date(startDate as string),
        },
      });
    } else if (endDate) {
      andConditions.push({
        createdAt: {
          [Op.lte]: new Date(endDate as string),
        },
      });
    }

    const whereCondition = {
      [Op.and]: andConditions,
    };

    // ==============================
    // ✅ STEP 4: QUERY
    // ==============================
    const { count, rows } = await Report.findAndCountAll({
      where: whereCondition,
      limit: pageSize,
      offset,
      order: [["createdAt", "DESC"]],
    });

    // ==============================
    // ✅ RESPONSE
    // ==============================
    createSuccess(res, "Reports fetched successfully", {
      totalItems: count,
      currentPage: pageNumber,
      totalPages: Math.ceil(count / pageSize),
      // parent: parentUser,
      // rootAdmin: rootAdmin,
      data: rows,
    });

  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const createClient = async (
  req: Request,
  res: Response
): Promise<void> => {
  // Was an independent copy of POST /admin/create-client; both now share
  // one implementation (and its company-scoped, race-safe duplicate check).
  return AdminController.createClient(req, res);
};

// App password reset: /api/verify-otp stores "verified:<otp>" in users.otp
// for this long; /api/reset-password accepts only that (or the OTP itself).
const VERIFIED_OTP_PREFIX = "verified:";
const RESET_WINDOW_MS = 10 * 60 * 1000;

export const forgotPassword = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { email, tenantId } = req.body || {};

    if (!email) {
      badRequest(res, "Email is missing");
      return;
    }
    const loginTenantId = tenantId ? Number(tenantId) : null;
    const user: any = await Middleware.FindByEmailInTenant(User, email, loginTenantId);
    if (!user) {
      badRequest(res, "User not found");
      return;
    }
    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    // Save OTP + Expiry (10 minutes)
    user.otp = otp;
    user.otpExpiry = new Date(Date.now() + 10 * 60 * 1000);
    await user.save();
    await PasswordOtp.resetEmailOtpAttempts(Number(user.id));

    // Send response FIRST
    createSuccess(res, "OTP sent to your email");

    // Send email in background (no await required)
    forgotpassword("Password Reset OTP", otp, user.email, user.otpExpiry);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const verifyOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, otp, tenantId } = req.body || {};

    if (!email || !otp) {
      badRequest(res, "Email and OTP are required");
      return;
    }

    const loginTenantId = tenantId ? Number(tenantId) : null;
    const user: any = await Middleware.FindByEmailInTenant(User, email, loginTenantId);

    if (!user) {
      badRequest(res, "User not found");
      return;
    }

    // Either the e-mail OTP or a code the owner / an admin generated
    // (modules/passwordOtp). 5 wrong tries max for each.
    const emailOk = user.otp === otp && !!user.otpExpiry && new Date(user.otpExpiry) >= new Date();
    const emailLocked = (await PasswordOtp.emailOtpAttempts(Number(user.id))) >= PasswordOtp.MAX_ATTEMPTS;
    if (!(emailOk && !emailLocked)) {
      if (await PasswordOtp.matchAdminOtp(Number(user.id), otp)) {
        // fall through: marked verified below, consumed by /reset-password
      } else {
        await PasswordOtp.recordEmailOtpFailure(Number(user.id));
        if (emailLocked) { badRequest(res, PasswordOtp.TOO_MANY_ATTEMPTS); return; }
        if (user.otp === otp) { badRequest(res, "OTP has expired"); return; }
        badRequest(res, "Invalid OTP");
        return;
      }
    }

    // OTP verified → mark it verified (not cleared): POST /api/reset-password
    // only works after this, within RESET_WINDOW_MS, and then consumes it.
    // Clearing it here left reset-password with nothing to check, so it
    // changed any account's password from just an e-mail address.
    user.otp = `${VERIFIED_OTP_PREFIX}${otp}`;
    user.otpExpiry = new Date(Date.now() + RESET_WINDOW_MS);
    await user.save();

    createSuccess(res, "OTP verified successfully");
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};


export const changePassword = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { email, newPassword, tenantId, otp } = req.body || {};

    if (!email || !newPassword) {
      badRequest(res, "Email and new password are required");
      return;
    }

    // FIX: this used to set the password of EVERY account with that e-mail
    // from just { email, newPassword } — no OTP at all — so anyone could take
    // over any account. Now it needs proof of the OTP: either the OTP itself
    // in the body, or a successful /api/verify-otp for this account in the
    // last RESET_WINDOW_MS (what the current app does). Single use.
    const loginTenantId = tenantId ? Number(tenantId) : null;
    const user: any = await Middleware.FindByEmailInTenant(User, email, loginTenantId);
    const saved = String(user?.otp ?? "");
    const unexpired = !!user?.otpExpiry && new Date(user.otpExpiry) >= new Date();
    const proven = otp
      ? saved === String(otp) || saved === `${VERIFIED_OTP_PREFIX}${otp}`
      : saved.startsWith(VERIFIED_OTP_PREFIX);
    // A code from the owner / an admin also works here directly.
    const adminOk = !!user && !!otp && !(proven && unexpired) && (await PasswordOtp.matchAdminOtp(Number(user.id), otp, { consume: true }));
    if (!adminOk) {
      if (!user || !saved || !proven) {
        badRequest(res, otp ? "Invalid OTP" : "Please verify the OTP sent to your email first");
        return;
      }
      if (!unexpired) {
        badRequest(res, "OTP has expired");
        return;
      }
    }

    user.set("password", newPassword); // hashed by the model's beforeUpdate hook
    user.otp = null;
    user.otpExpiry = null;
    await user.save();
    await PasswordOtp.afterPasswordReset(Number(user.id));

    createSuccess(res, "Password changed successfully");
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Something went wrong";
    badRequest(res, errorMessage);
  }
};

export const getDashboardMobile = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { userId, role, companyId } = req.userData as JwtPayload;

    // Role-based scope, same endpoint: a manager's mobile home screen needs
    // team HR-ops KPIs (team size, present today, pending leave/expense
    // approvals, meetings this week, attendance/punctuality/task rates) —
    // "the manager's functionality" for this route — delegate to the
    // dashboard-summary handler (identical to /admin/dashboard-summary)
    // instead of duplicating that computation here. employee keeps the
    // original quotation/invoice/report counts below, unchanged.
    // NOTE: the manager branch is completed further down — it needs the
    // same personal fields (shift / presentDays / casualLeaves) that a
    // employee gets, so those are computed once for BOTH roles below and
    // merged with the team KPIs. Delegating wholesale here (as this used to)
    // returned only team numbers and silently dropped the manager's own
    // shift, attendance and leave balance from their mobile home screen.

    // Full hierarchy (parents/grandparents AND subordinates), same approach
    // as getInvoice: anchor at the company admin so ancestors are included,
    // then walk the whole tree down from there via getAllSubordinateIds.
    // Deliberately broader than getCompanyScopedChildUserIds (descendants
    // only), which getSalesPerformance below still uses unchanged.
    // FIX: getAllSubordinateIds climbed to the TENANT owner, mixing every
    // company the tenant owns into these counts — now the same company-
    // scoped org as getInvoice.
    const callerCompanyId = companyId ? Number(companyId) : null;
    const allUserIds = await getCompanyOrgUserIds(req.userData as JwtPayload);

    const commonFilter = {
      userId: { [Op.in]: allUserIds },
      status: { [Op.notIn]: ["cancelled", "deleted"] },
    };

    const saleordercount = await Quotations.count({
      where: commonFilter,
    });

    const perfomaInvoice = await Invoices.count({
      where: {
        userId: { [Op.in]: allUserIds },
        [Op.and]: [
          { status: { [Op.in]: ["draft", "imported"] } },
          { status: { [Op.notIn]: ["cancelled", "deleted"] } },
        ],
      },
    });

    const invoice = await Invoices.count({
      where: {
        userId: { [Op.in]: allUserIds },
        [Op.and]: [
          { status: "accepted" },
          { status: { [Op.notIn]: ["cancelled", "deleted"] } },
        ],
      },
    });

    const Reports = await Report.count({
      where: commonFilter,
    });

    // ── New fields: shift, presentDays, casualLeaves ──────────────────
    // 1. Employee's assigned shift
    const userWithShift = await User.findByPk(Number(userId), {
      attributes: ["id"],
      include: [{ model: Shift, as: "shift" }],
    });
    const shift = (userWithShift as any)?.shift ?? null;

    // 2. Days present in the current month (IST-safe boundaries)
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(Date.now() + IST_OFFSET_MS);
    const istYear = nowIST.getUTCFullYear();
    const istMonth = nowIST.getUTCMonth(); // 0-based
    const mm = String(istMonth + 1).padStart(2, "0");
    const startDateStr = `${istYear}-${mm}-01`;
    const lastDay = new Date(Date.UTC(istYear, istMonth + 1, 0)).getUTCDate();
    const endDateStr = `${istYear}-${mm}-${String(lastDay).padStart(2, "0")}`;

    const presentDays = await Attendance.count({
      where: {
        employee_id: Number(userId),
        status: { [Op.in]: ["present", "out"] },
        date: { [Op.between]: [startDateStr, endDateStr] },
      },
    });

    // 3. Casual leave balance for the current year (company's casual leave type)
    let casualLeaves = { allocated: 0, used: 0, remaining: 0 };
    const casualType = await findCompanyLeaveForLegacyType(callerCompanyId, "casual");
    if (casualType) {
      const b: any = await resolveLeaveTypeBalance(Number(userId), casualType, istYear, Number(userId));
      const allocated = (b.allocated || 0) + (b.carriedForward || 0);
      const used = b.used || 0;
      const pendingCasual = await Leave.findAll({
        where: {
          employee_id: Number(userId),
          status: "pending",
          [Op.or]: [
            { companyLeaveId: casualType.id },
            { companyLeaveId: null, leave_type: { [Op.in]: legacyTypesDrawingFrom("casual") } },
          ],
        },
        attributes: ["from_date", "to_date", "leave_type"],
      });
      const pending = pendingCasual.reduce((acc: number, pl: any) => {
        const plYear = Number(getISTDateString(new Date(pl.from_date)).slice(0, 4));
        return plYear === istYear ? acc + countLeaveRequestDays(pl) : acc;
      }, 0);
      casualLeaves = { allocated, used, remaining: Math.max(0, allocated - used - pending) };
    }

    // Same endpoint, same field names, richer scope for a manager — the
    // pattern every role-aware /api route here follows: a employee gets
    // exactly what they always got, a manager gets the team-scoped version
    // of the SAME payload with their oversight numbers added on top.
    //
    // The four counts above are already team-scoped for a manager (allUserIds
    // is self + company-scoped descendants), so the mobile home screen's
    // existing tiles keep working unchanged for both roles — for a manager
    // they simply cover the whole team instead of one person. Previously the
    // manager branch discarded them entirely and returned only HR KPIs,
    // leaving those tiles empty.
    const base = {
      saleordercount,
      perfomaInvoice,
      invoice,
      Reports,
      // Personal fields — every role sees their own shift, attendance and
      // leave balance, a manager included.
      shift,
      presentDays,
      casualLeaves,
    };

    if (role === "manager") {
      // Superset: the shared tiles above (team-scoped) + the team HR-ops
      // KPIs, the identical numbers /admin/dashboard-summary serves.
      const summary = await AdminController.buildDashboardSummary(req.userData as JwtPayload);
      createSuccess(res, "Dashboard data fetched successfully", { ...base, ...summary });
      return;
    }

    createSuccess(res, "Dashboard data fetched successfully", base);
  } catch (error) {
    console.error(error);
    badRequest(
      res,
      error instanceof Error ? error.message : "Something went wrong"
    );
  }
};

// Sales person's own meeting-completion performance for the mobile app.
// Lets the logged-in user check their completed-meeting % day-wise (current week),
// month-wise (current month) or year-wise (current year) — used for the
// "Sales Performance" chart on the mobile dashboard.
export const getSalesPerformance = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { userId, role, companyId } = req.userData as JwtPayload;
    const finalUserId = Number(userId);

    // Role-based scope: a manager sees their whole team's completion rate
    // (self + recursive employee reports, same team scope every other
    // team-oversight endpoint uses); every other role (employee) keeps
    // the original self-only behavior unchanged.
    //
    // Company-scoped: a manager assigned to more than one company must only
    // see the meetings of the team belonging to the company this token is
    // currently acting in — getAllChildUserIds alone leaked the other
    // company's employees into these numbers.
    const callerCompanyId = companyId ? Number(companyId) : null;
    const scopeUserIds =
      role === "manager"
        ? [finalUserId, ...(await getCompanyScopedChildUserIds(finalUserId, callerCompanyId))]
        : [finalUserId];

    const range = String(req.query.range || "week").toLowerCase();
    if (!["week", "month", "year"].includes(range)) {
      badRequest(res, "range must be one of: week, month, year");
      return;
    }

    const now = new Date();
    let startDate: Date;
    let endDate: Date;
    let buckets: { key: number; label: string }[];

    // FIX: week/month/year start-end were derived via now.getDay()/
    // getFullYear()/getMonth() and the multi-arg Date constructor, which
    // read/interpret in the server process's OS-local timezone — only
    // correct here because this dev machine's OS timezone happens to be
    // Asia/Kolkata (not guaranteed on the production host). Shifting by the
    // fixed IST offset first and working in UTC-getter space (then shifting
    // back to real UTC instants) keeps the "current week/month/year" bucket
    // correct in IST regardless of server OS timezone — same pattern used
    // for dashboard-summary's weekStart/weekEnd and the meeting trend chart.
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(now.getTime() + IST_OFFSET_MS);

    if (range === "week") {
      // Monday-start week containing "now" (IST)
      const mondayOffset = (nowIST.getUTCDay() + 6) % 7; // Mon=0 ... Sun=6
      const weekStartIST = new Date(nowIST);
      weekStartIST.setUTCDate(nowIST.getUTCDate() - mondayOffset);
      weekStartIST.setUTCHours(0, 0, 0, 0);
      startDate = new Date(weekStartIST.getTime() - IST_OFFSET_MS);

      const weekEndIST = new Date(weekStartIST);
      weekEndIST.setUTCDate(weekStartIST.getUTCDate() + 6);
      weekEndIST.setUTCHours(23, 59, 59, 999);
      endDate = new Date(weekEndIST.getTime() - IST_OFFSET_MS);

      const labels = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
      buckets = labels.map((label, key) => ({ key, label }));
    } else if (range === "month") {
      const istYear = nowIST.getUTCFullYear();
      const istMonth = nowIST.getUTCMonth();
      startDate = new Date(Date.UTC(istYear, istMonth, 1) - IST_OFFSET_MS);
      endDate = new Date(Date.UTC(istYear, istMonth + 1, 0, 23, 59, 59, 999) - IST_OFFSET_MS);

      const daysInMonth = new Date(Date.UTC(istYear, istMonth + 1, 0)).getUTCDate();
      buckets = Array.from({ length: daysInMonth }, (_, i) => ({
        key: i + 1,
        label: String(i + 1),
      }));
    } else {
      const istYear = nowIST.getUTCFullYear();
      startDate = new Date(Date.UTC(istYear, 0, 1) - IST_OFFSET_MS);
      endDate = new Date(Date.UTC(istYear, 11, 31, 23, 59, 59, 999) - IST_OFFSET_MS);

      const labels = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
      ];
      buckets = labels.map((label, key) => ({ key, label }));
    }

    const meetings = await Meeting.findAll({
      where: {
        userId: { [Op.in]: scopeUserIds },
        status: { [Op.ne]: "cancelled" },
        createdAt: { [Op.between]: [startDate, endDate] },
      },
      attributes: ["id", "status", "createdAt"],
    });

    const bucketStats = new Map<number, { total: number; completed: number }>();
    buckets.forEach((b) => bucketStats.set(b.key, { total: 0, completed: 0 }));

    meetings.forEach((m: any) => {
      // FIX: was date.getDay()/getDate()/getMonth() (OS-local getters) —
      // same timezone-dependency as the boundary computation above. Shift
      // into IST before reading the day-of-week/day-of-month/month so a
      // meeting near the IST day/month boundary lands in the same bucket a
      // manager/admin in India would expect, regardless of server OS tz.
      const dateIST = new Date(new Date(m.createdAt).getTime() + IST_OFFSET_MS);
      let key: number;

      if (range === "week") key = (dateIST.getUTCDay() + 6) % 7;
      else if (range === "month") key = dateIST.getUTCDate();
      else key = dateIST.getUTCMonth();

      const stat = bucketStats.get(key);
      if (!stat) return;

      stat.total += 1;
      if (m.status === "out" || m.status === "completed") stat.completed += 1;
    });

    let totalMeetings = 0;
    let completedMeetings = 0;

    const chart = buckets.map((b) => {
      const stat = bucketStats.get(b.key)!;
      totalMeetings += stat.total;
      completedMeetings += stat.completed;

      const percentage =
        stat.total > 0
          ? Math.round((stat.completed / stat.total) * 1000) / 10
          : 0;

      return {
        label: b.label,
        totalMeetings: stat.total,
        completedMeetings: stat.completed,
        percentage,
      };
    });

    const averageKpi =
      totalMeetings > 0
        ? Math.round((completedMeetings / totalMeetings) * 1000) / 10
        : 0;

    createSuccess(res, "Sales performance fetched successfully", {
      range,
      scope: role === "manager" ? "team" : "self",
      startDate,
      endDate,
      totalMeetings,
      completedMeetings,
      averageKpi,
      chart,
    });
  } catch (error) {
    console.error(error);
    badRequest(
      res,
      error instanceof Error ? error.message : "Something went wrong"
    );
  }
};

export const getBranchall = async (req: Request, res: Response): Promise<void> => {
  try {
    const { companyId, branchId } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(Math.max(1, Number(req.query.limit) || 10), 100);
    const offset = (page - 1) * limit;

    const whereClause: any = {};

    if (companyId) {
      whereClause.companyId = Number(companyId);
    } else if (branchId) {
      whereClause.id = Number(branchId);
    }

    // FIX: with no companyId this returned every company's branches. Always
    // restrict to the caller's own companies (an explicit companyId outside
    // them simply matches nothing).
    const userData = req.userData as JwtPayload;
    const accessibleIds = await getAccessibleCompanyIds(Number(userData.userId), userData.role, userData.companyId);
    if (accessibleIds) {
      whereClause.companyId = companyId
        ? (accessibleIds.includes(Number(companyId)) ? Number(companyId) : -1)
        : { [Op.in]: accessibleIds };
    }

    // Tally-connected companies: employees/managers see only the main branch
    // (shared/tallyBranchLock.ts). Companies not connected to Tally are
    // queried exactly as before.
    if (accessibleIds && TALLY_LOCKED_ROLES.includes(String(userData.role))) {
      const companyIds = companyId
        ? (accessibleIds.includes(Number(companyId)) ? [Number(companyId)] : [])
        : accessibleIds.map(Number);
      const locks = (await Promise.all(companyIds.map((c) => getTallyBranchLock(c)))).filter((l) => l?.tallyConnected);
      if (locks.length) {
        const clauses = companyIds.map((c) => {
          const lock = locks.find((l) => l!.companyId === c);
          return lock ? { companyId: c, id: lock.mainBranch?.id ?? -1 } : { companyId: c };
        });
        delete whereClause.companyId;
        whereClause[Op.or] = clauses;
      }
    }

    const { count, rows } = await Branch.findAndCountAll({
      where: whereClause,
      limit,
      offset,
      order: [["id", "ASC"]],
    });

    createSuccess(res, "Branches fetched successfully", {
      branches: rows,
      total: count,
      page,
      limit,
      totalPages: Math.ceil(count / limit),
    });
  } catch (error) {
    badRequest(
      res,
      error instanceof Error ? error.message : "Something went wrong"
    );
  }
};

// Registers / refreshes this device's FCM push token for the logged-in user.
// The app calls this on startup and whenever FCM rotates the token, so a
// device whose token wasn't ready at login (iOS waits for APNs) or that got a
// new token later still receives pushes without logging in again.
export const UpdateDeviceToken = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const userId = Number(userData.userId);
    const deviceToken = typeof req.body?.deviceToken === "string" ? req.body.deviceToken.trim() : "";
    const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";
    const { deviceType, devicemodel, devicename } = req.body ?? {};

    if (!deviceToken || deviceToken === "null" || deviceToken.length > 255) {
      badRequest(res, "A valid deviceToken is required");
      return;
    }

    const fields: any = { userId, deviceToken, isActive: true };
    if (deviceId) fields.deviceId = deviceId;
    if (["android", "ios", "web"].includes(deviceType)) fields.deviceType = deviceType;
    if (devicemodel) fields.devicemodel = String(devicemodel);
    if (devicename) fields.devicename = String(devicename);

    // Same matching as Login: the token or this physical device. A token
    // that moved to this user (shared phone) is taken over, as on login.
    const existing = await Device.findOne({
      where: { [Op.or]: [{ deviceToken }, ...(deviceId ? [{ deviceId }] : [])] },
    });
    const row = existing ? await existing.update(fields) : await Device.create(fields);

    // Older rows for this same phone (same token, or same deviceId with an
    // old token) stay active otherwise, and each one gets its own copy of
    // every push — the "chat notification arrives twice" bug.
    await Device.update(
      { isActive: false },
      {
        where: {
          id: { [Op.ne]: (row as any).id },
          [Op.or]: [{ deviceToken }, ...(deviceId ? [{ deviceId }] : [])],
        },
      }
    );

    createSuccess(res, "Device token updated");
  } catch (error) {
    badRequest(res, error instanceof Error ? error.message : "Something went wrong");
  }
};
