const companyFullAttributes = [
  "id", "companyName", "legalName", "registrationNo", "gst", "pan", "industry", "companySize",
  "website", "companyEmail", "companyPhone", "city", "state", "country", "zipcode",
  "timezone", "currency", "payrollCycle", "userId", "adminId", "managerId",
  "companyProfileImg", "companyStampImg", "companySignatureImg",
  "lateMarkAfter", "autoHalfDayAfter", "geoFencingRequired", "officeLocationRequired", "overtimeAllowed",
  "companyWorkingDays", "altSaturday", "halfSaturday",
  "casualHolidaysTotal", "casualHolidaysPerMonth", "casualHolidayNotice", "casualHolidayApprovalRequired",
  "casualHolidayCarryForward", "casualCarryForwardLimit", "casualCarryForwardExpiry",
  "compOffMinHours", "compOffExpiryDays", "compOffApprovalRequired", "vehicleAllowanceRatePerKm"
];

import { Op } from "sequelize";
import {
  User,
  Company,
  CompanyManager,
  CompanyAdmin,
  Branch,
  Shift,
  Department,
  CompanyLeave,
  CompanyBank,
  Permission,
  UserPermission,
} from "../../config/dbConnection";

// ============================================================
// Auth repository — wraps all direct Sequelize access for this domain.
// Covers Register/Login/Logout/GetProfile/UpdateProfile/UpdatePassword/
// forgotPassword/verifyOtp/changePassword.
// ============================================================

export const findUserById = (id: number, attributes?: string[]) =>
  User.findByPk(id, attributes ? { attributes } : undefined);

export const createUser = (row: any) => User.create(row);

export const findUserWithCreatedUsers = (id: number) =>
  User.findByPk(id, {
    include: [{ model: User, as: "createdUsers", attributes: ["id"], through: { attributes: [] } }],
  });

export const findUserByRoleAndId = (id: number, role: string) =>
  User.findOne({ where: { id, role }, attributes: ["id"] });

export const findPermissionsByIds = (ids: number[]) =>
  Permission.findAll({ where: { id: { [Op.in]: ids } }, attributes: ["id"] });

export const findUserPermissionsForUser = (userId: number) =>
  UserPermission.findAll({ where: { userId }, attributes: ["permissionId"] });

export const grantPermission = (params: {
  userId: number;
  permissionId: number;
  companyId: number | null;
  grantedBy: number;
}) =>
  UserPermission.findOrCreate({
    where: { userId: params.userId, permissionId: params.permissionId, companyId: params.companyId },
    defaults: {
      userId: params.userId,
      permissionId: params.permissionId,
      companyId: params.companyId,
      grantedBy: params.grantedBy,
    },
  });

export const findCompanyByAdminId = (adminId: number) =>
  (Company as any).findOne({ where: { adminId }, attributes: ["id"] });

export const findCompanyManagerAssignment = (managerId: number) =>
  (CompanyManager as any).findOne({ where: { managerId }, attributes: ["companyId"] });

export const findCompanyByUserId = (userId: number) =>
  (Company as any).findOne({ where: { userId }, attributes: ["id"], order: [["id", "ASC"]] });

export const findFirstUserPermissionCompany = (userId: number) =>
  UserPermission.findOne({ where: { userId }, attributes: ["companyId"] });

export const findCompanyByIdAndAdmin = (id: number, adminId: number) =>
  (Company as any).findOne({ where: { id, adminId }, attributes: ["id"] });

export const findCompanyManagerAssignmentFor = (companyId: number, managerId: number) =>
  (CompanyManager as any).findOne({ where: { companyId, managerId }, attributes: ["id"] });

export const findCompanyByIdAndManagerOwner = (id: number, managerId: number) =>
  (Company as any).findOne({ where: { id, managerId }, attributes: ["id"] });

// "user" is a tenant root — owns companies directly via Company.userId, no
// junction/creator-chain involved. Mirrors findCompanyByIdAndAdmin/
// findCompanyByIdAndManagerOwner above for resolveLoginCompanyId's
// restore-last-active-company check.
export const findCompanyByIdAndUserOwner = (id: number, userId: number) =>
  (Company as any).findOne({ where: { id, userId }, attributes: ["id"] });

// Multi-company admin support (mirrors the CompanyManager lookups above)
export const findCompanyAdminAssignment = (adminId: number) =>
  (CompanyAdmin as any).findOne({ where: { adminId }, attributes: ["companyId"] });

export const findCompanyAdminAssignmentFor = (companyId: number, adminId: number) =>
  (CompanyAdmin as any).findOne({ where: { companyId, adminId }, attributes: ["id"] });

export const findAllPermissions = (ordered?: boolean) =>
  ordered
    ? Permission.findAll({ order: [["module", "ASC"], ["action", "ASC"]] })
    : Permission.findAll({ attributes: ["module", "action"] });

// FIX: previously filtered by { userId, companyId } — but permission grants
// (assignPermissions in permission.ts) are written without a companyId (that
// column is left null), so the exact-match filter silently returned zero
// rows for every manager/employee, even ones with permissions actually
// assigned. loadUserPermissionsFromDB in checkPermission.ts (the real
// enforcement gate used on every protected route) already queries by userId
// alone — this brings the login/getProfile response in line with that same,
// already-correct behavior instead of two divergent sources of truth.
export const findUserPermissionsWithPermission = (userId: number) =>
  UserPermission.findAll({
    where: { userId },
    include: [{ model: Permission, as: "permission", attributes: ["module", "action"] }],
  });

export const updateUserFields = (id: number, fields: any) => User.update(fields, { where: { id } });

export const findUserWithProfileIncludes = (id: number, role: string, includeCompanyRelations: boolean) => {
  const userAttributes = [
    "id", "employeeCode", "firstName", "lastName", "email", "phone", "dob", "profile",
    "role", "status", "branchId", "departmentId", "shiftId", "tenantId", "createdBy",
    "canViewAllBranches", "tallyGuid", "tallyName", "tallyStartDate", "createdAt", "updatedAt","isAttendancePhotoRequired", "attendanceAccess"
  ];

  if (role === "super_admin") {
    return User.findByPk(id, { attributes: userAttributes });
  }

  const companyIncludes = [
    { model: Branch, as: "branches", attributes: ["id", "branchName", "branchCode", "branchCity", "branchState", "branchCountry", "postalCode", "addressLine1", "addressLine2", "branchEmail", "branchPhone", "latitude", "longitude", "geoRadius", "companyId"] },
    { model: Shift, as: "shifts", attributes: ["id", "shiftName", "shiftCode", "startTime", "endTime", "fullDayHours", "nightShift", "breakMinutes", "workingHours", "lateMarkAfter", "halfDayAfter", "branchId", "companyId"] },
    // FIX: workingDays/customWorkingDays (migration 0003_department_working_
    // days.ts) were missing from this attribute list, so every department
    // reaching the frontend via GET /getprofile came back with both
    // undefined — Settings > Departments then always rendered a department
    // as "inheriting" (customWorkingDays undefined -> falsy) and, worse,
    // silently discarded any department's real custom day selection.
    { model: Department, as: "departments", attributes: ["id", "deptName", "deptCode", "deptHead", "branchId", "shiftId", "maxHeadcount", "companyId", "workingDays", "customWorkingDays"] },
    { model: CompanyLeave, as: "companyLeaves", attributes: ["id", "leaveName", "leaveCode", "leavesPerYear", "carryForward", "status", "companyId"] },
    { model: CompanyBank, as: "companyBanks" },
  ];

  const include: any[] = [
    // branchCity/State/Country: the web sale order form uses the own branch's
    // state for CGST+SGST vs IGST when an employee can't see the branch list.
    { model: Branch, as: "branch", attributes: ["id", "branchName", "branchCode", "branchCity", "branchState", "branchCountry", "latitude", "longitude", "geoRadius"] },
    { model: Department, as: "department", attributes: ["id", "deptName", "deptCode"] }
  ];

  if (includeCompanyRelations) {
    include.push({
      model: Company,
      as: "company",
      attributes: companyFullAttributes,
      include: companyIncludes
    });
  }

  return User.findByPk(id, { attributes: userAttributes, include });
};

export const findCompanyWithFullDetail = (companyId: number) => {
  const companyIncludes = [
    { model: Branch, as: "branches", attributes: ["id", "branchName", "branchCode", "branchCity", "branchState", "branchCountry", "postalCode", "addressLine1", "addressLine2", "branchEmail", "branchPhone", "latitude", "longitude", "geoRadius", "companyId"] },
    { model: Shift, as: "shifts", attributes: ["id", "shiftName", "shiftCode", "startTime", "endTime", "fullDayHours", "nightShift", "breakMinutes", "workingHours", "lateMarkAfter", "halfDayAfter", "branchId", "companyId"] },
    // FIX: see the matching comment in findUserWithProfileIncludes above —
    // workingDays/customWorkingDays were missing here too.
    { model: Department, as: "departments", attributes: ["id", "deptName", "deptCode", "deptHead", "branchId", "shiftId", "maxHeadcount", "companyId", "workingDays", "customWorkingDays"] },
    { model: CompanyLeave, as: "companyLeaves", attributes: ["id", "leaveName", "leaveCode", "leavesPerYear", "carryForward", "status", "companyId"] },
    { model: CompanyBank, as: "companyBanks" },
  ];
  return Company.findByPk(companyId, {
    attributes: companyFullAttributes,
    include: companyIncludes
  });
};
