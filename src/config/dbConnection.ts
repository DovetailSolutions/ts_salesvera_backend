import dotenv from "dotenv";
dotenv.config();

// Validates required DB_*/JWT_SECRET env vars before this module builds its
// Sequelize connection — every entry point that imports dbConnection (the
// server, and the standalone scripts in src/scripts/) gets this check for
// free, instead of each one needing to remember to run it first.
import { DB_HOST, DB_PORT, DB_NAME, DB_USER_NAME, DB_PASSWORD } from "./env";

import { Sequelize } from "sequelize";
const env = process.env;

// ===== MODELS =====
import { createUserModel } from "../app/model/user";
import { CategoryModel } from "../app/model/category";
import { SubCategoryModel } from "../app/model/subCategory";

import { MeetingModel } from "../app/model/meeting";
import { MeetingImageModel } from "../app/model/meetingImage";
import { MeetingCompanyModel } from "../app/model/meetingCompany";
import { UserModel } from "../app/model/meetingUser";

import { DeviceModel } from "../app/model/device";

import { Attendance } from "../app/model/attendance";
import { Leave } from "../app/model/leaverequests";

import { Expense } from "../app/model/expense";
import { ExpenseImage } from "../app/model/expanseImages";

import { ChatRoom } from "../app/model/chatRoom";
import { ChatParticipant } from "../app/model/ChatParticipant";
import { Message } from "../app/model/Message";

import { Quotations } from "../app/model/quotations";

import { CompanyModell } from "../app/model/company";
import { CompanyManagerModel } from "../app/model/companyManager";
import { CompanyAdminModel } from "../app/model/companyAdmin";
import { BranchModel } from "../app/model/branch";
import { UserBranchModel } from "../app/model/userBranch";
import { ShiftModel } from "../app/model/shift";
import { DepartmentModel } from "../app/model/department";
import { HolidayModel } from "../app/model/holiday";

import { CompanyLeave } from "../app/model/Leave";
import { EmployeeLeaveBalance } from "../app/model/EmployeeLeaveBalance";
import { EmployeeLeaveTypeBalance } from "../app/model/EmployeeLeaveTypeBalance";

import { CompanyBankModel } from "../app/model/bank";

import { Invoices } from "../app/model/Invoice";

import { RecordSales } from "../app/model/saleRecord";
import { Notification } from "../app/model/Notification";
import { RepostModel } from "../app/model/report";
import { Announcement } from "../app/model/Announcement";
import { AnnouncementRecipient } from "../app/model/AnnouncementRecipient";


// RBAC Models
import { PermissionModel } from "../app/model/permission";
import { UserPermissionModel } from "../app/model/userPermission";

import { Task } from "../app/model/task";
import { TaskHistory } from "../app/model/taskHistory";
import { TaskComment } from "../app/model/taskComment";

import { ContactQuery } from "../app/model/contactQuery";

import { UserGeoFencing } from "../app/model/userGeoFencing";
import { SalesPersonTravelLog } from "../app/model/salesPersonTravelLog";
import { AttendanceTrustedDevice } from "../app/model/attendanceTrustedDevice";
import { AttendanceDeviceChangeRequest } from "../app/model/attendanceDeviceChangeRequest";
import { AttendanceAuditLog } from "../app/model/attendanceAuditLog";
import { RefreshSession } from "../app/model/refreshSession";
import { AttendanceRegularization } from "../app/model/attendanceRegularization";
import { CompanyVehicleAllowanceRate } from "../app/model/companyVehicleAllowanceRate";
import { UserVehicleAllowanceRate } from "../app/model/userVehicleAllowanceRate";
import { TenantSetupStatus, CompanySetupStatus } from "../app/model/setupStatus";
import { SetupAuditLog } from "../app/model/setupAuditLog";
import { SubscriptionPlan } from "../app/model/subscriptionPlan";
import { Subscription } from "../app/model/subscription";
import { Payment } from "../app/model/payment";
import { AccessExtensionRequest } from "../app/model/accessExtensionRequest";
import { AccessAuditLog } from "../app/model/accessAuditLog";
import { SubscriptionAddon } from "../app/model/subscriptionAddon";
import { TallyMaster } from "../app/model/tallyMaster";
import { EmployeeExtraDetails } from "../app/model/employeeExtraDetails";
import { EmployeeBankAccount } from "../app/model/employeeBankAccount";

// ===== SEQUELIZE INIT =====
// DB_NAME/DB_USER_NAME/DB_PASSWORD/DB_HOST/DB_PORT are guaranteed set at
// this point — env.ts (imported above) exits the process if any are missing,
// so there's no silent "default_db"/"default_user" fallback to mask a
// misconfigured environment.
const sequelize = new Sequelize(
  DB_NAME,
  DB_USER_NAME,
  DB_PASSWORD,
  {
    host: DB_HOST,
    port: Number(DB_PORT),
    dialect: "postgres",
    logging: false,
    // PERF: the default pool (max 5, idle connections closed after 10s) made
    // requests wait for a free connection when a page fires several API calls
    // at once, and re-opened connections after every short pause — each new
    // SSL connection to the remote DB costs ~0.7s. Keep a few warm and allow
    // more in parallel (the server allows 100). Overridable via env.
    pool: {
      max: Number(process.env.DB_POOL_MAX) || 15,
      min: Number(process.env.DB_POOL_MIN) || 2,
      idle: Number(process.env.DB_POOL_IDLE_MS) || 60_000,
      acquire: Number(process.env.DB_POOL_ACQUIRE_MS) || 30_000,
      evict: 10_000,
    },
    // keepAlive: the warm pool connections sit idle between requests, and
    // the network to the remote DB silently drops idle TCP connections; the
    // next query on one then failed with "Connection terminated
    // unexpectedly" (a 500 for that request). TCP keep-alive probes keep
    // them open (probe delay: afterConnect below — Sequelize doesn't pass
    // keepAliveInitialDelayMillis on). Nothing is retried, so no query can
    // run twice.
    dialectOptions: {
      keepAlive: true,
      ...(DB_HOST !== "127.0.0.1" && DB_HOST !== "localhost"
        ? {
            ssl: {
              require: true,
              rejectUnauthorized: false,
            },
          }
        : {}),
    },
    hooks: {
      afterConnect: (connection: any) => {
        // First keep-alive probe after this much idle time (the OS default
        // can be 2 hours, longer than the network keeps an idle connection).
        const socket = connection?.connection?.stream;
        if (socket && typeof socket.setKeepAlive === "function") {
          socket.setKeepAlive(true, Number(process.env.DB_KEEPALIVE_DELAY_MS) || 10_000);
        }
      },
    },
  }


);

// ===== INIT MODELS =====

// Core
const User = createUserModel(sequelize);
const Category = CategoryModel(sequelize);
const SubCategory = SubCategoryModel(sequelize);

// Meeting
const Meeting = MeetingModel(sequelize);
const MeetingImage = MeetingImageModel(sequelize);
const MeetingCompany = MeetingCompanyModel(sequelize);
const MeetingUser = UserModel(sequelize);

// Device
const Device = DeviceModel(sequelize);

// HR
Attendance.initModel(sequelize);
Leave.initModel(sequelize);
UserGeoFencing.initModel(sequelize);
  SalesPersonTravelLog.initModel(sequelize);
AttendanceTrustedDevice.initModel(sequelize);
AttendanceDeviceChangeRequest.initModel(sequelize);
AttendanceAuditLog.initModel(sequelize);
RefreshSession.initModel(sequelize);
AttendanceRegularization.initModel(sequelize);
CompanyVehicleAllowanceRate.initModel(sequelize);
UserVehicleAllowanceRate.initModel(sequelize);
TenantSetupStatus.initModel(sequelize);
CompanySetupStatus.initModel(sequelize);
SetupAuditLog.initModel(sequelize);
SubscriptionPlan.initModel(sequelize);
Subscription.initModel(sequelize);
Payment.initModel(sequelize);
AccessExtensionRequest.initModel(sequelize);
AccessAuditLog.initModel(sequelize);
SubscriptionAddon.initModel(sequelize);
EmployeeExtraDetails.initModel(sequelize);
EmployeeBankAccount.initModel(sequelize);

// Expense
Expense.initModel(sequelize);
ExpenseImage.initModel(sequelize);

// Chat
ChatRoom.initModel(sequelize);
ChatParticipant.initModel(sequelize);
Message.initModel(sequelize);

// Sales
Quotations.initModel(sequelize);

// Company Structure
const Company = CompanyModell(sequelize);
const CompanyManager = CompanyManagerModel(sequelize);
const CompanyAdmin = CompanyAdminModel(sequelize);
const Branch = BranchModel(sequelize);
const UserBranch = UserBranchModel(sequelize);

const Department = DepartmentModel(sequelize);
const Holiday = HolidayModel(sequelize);
const Shift = ShiftModel(sequelize);

CompanyLeave.initModel(sequelize);
EmployeeLeaveBalance.initModel(sequelize);
EmployeeLeaveTypeBalance.initModel(sequelize);

const CompanyBank = CompanyBankModel(sequelize);

Invoices.initModel(sequelize);

RecordSales.initModel(sequelize);
Notification.initModel(sequelize);
Announcement.initModel(sequelize);
AnnouncementRecipient.initModel(sequelize);

// RBAC
const Permission = PermissionModel(sequelize);
const UserPermission = UserPermissionModel(sequelize);

const Report = RepostModel(sequelize);

// Task Management
Task.initModel(sequelize);
TaskHistory.initModel(sequelize);
TaskComment.initModel(sequelize);

ContactQuery.initModel(sequelize);
TallyMaster.initModel(sequelize);

// ===== ASSOCIATIONS =====

// User self relation
User.belongsToMany(User, {
  through: "UserCreators",
  as: "creators",
  foreignKey: "user_id",
  otherKey: "created_by_user_id",
});

User.belongsToMany(User, {
  through: "UserCreators",
  as: "createdUsers",
  foreignKey: "created_by_user_id",
  otherKey: "user_id",
});

// Attendance / Leave
// SalesPersonTravelLog
  User.hasMany(SalesPersonTravelLog, { foreignKey: "userId", as: "travelLogs" });
  SalesPersonTravelLog.belongsTo(User, { foreignKey: "userId", as: "user" });
  Attendance.hasMany(SalesPersonTravelLog, { foreignKey: "attendanceId", as: "travelLogs" });
  SalesPersonTravelLog.belongsTo(Attendance, { foreignKey: "attendanceId", as: "attendance" });

  User.hasMany(Attendance, { foreignKey: "employee_id" });
Attendance.belongsTo(User, { foreignKey: "employee_id", as: "user" });

User.hasMany(Leave, { foreignKey: "employee_id" });
Leave.belongsTo(User, { foreignKey: "employee_id", as: "user" });

User.hasMany(EmployeeLeaveBalance, { foreignKey: "employeeId", as: "leaveBalances" });
EmployeeLeaveBalance.belongsTo(User, { foreignKey: "employeeId", as: "employee" });

// Dynamic per-company-configured-leave-type balances (replaces the fixed
// casual/sick/paid columns above for anything driven by CompanyLeave).
User.hasMany(EmployeeLeaveTypeBalance, { foreignKey: "employeeId", as: "leaveTypeBalances" });
EmployeeLeaveTypeBalance.belongsTo(User, { foreignKey: "employeeId", as: "employee" });
CompanyLeave.hasMany(EmployeeLeaveTypeBalance, { foreignKey: "companyLeaveId", as: "balances" });
EmployeeLeaveTypeBalance.belongsTo(CompanyLeave, { foreignKey: "companyLeaveId", as: "leaveType" });

// Which configured leave type an Attendance/Leave-request row was granted under.
Attendance.belongsTo(CompanyLeave, { foreignKey: "companyLeaveId", as: "leaveType" });
CompanyLeave.hasMany(Attendance, { foreignKey: "companyLeaveId", as: "attendanceRows" });
Leave.belongsTo(CompanyLeave, { foreignKey: "companyLeaveId", as: "leaveTypeRef" });
CompanyLeave.hasMany(Leave, { foreignKey: "companyLeaveId", as: "leaveRequests" });

// Expense
User.hasMany(Expense, { foreignKey: "userId" });
Expense.belongsTo(User, { foreignKey: "userId", as: "user" });

Expense.hasMany(ExpenseImage, { foreignKey: "expenseId", as: "images" });
ExpenseImage.belongsTo(Expense, { foreignKey: "expenseId" });

// Employee profile (extra details + bank accounts) — see modules/employeeProfile
User.hasOne(EmployeeExtraDetails, { foreignKey: "userId", as: "extraDetails" });
EmployeeExtraDetails.belongsTo(User, { foreignKey: "userId", as: "user" });

User.hasMany(EmployeeBankAccount, { foreignKey: "userId", as: "bankAccounts" });
EmployeeBankAccount.belongsTo(User, { foreignKey: "userId", as: "user" });

// Chat
ChatRoom.hasMany(ChatParticipant, {
  foreignKey: "chatRoomId",
  as: "participants",
});
ChatParticipant.belongsTo(ChatRoom, { foreignKey: "chatRoomId" });

ChatRoom.hasMany(Message, {
  foreignKey: "chatRoomId",
  as: "messages",
});
Message.belongsTo(ChatRoom, { foreignKey: "chatRoomId" });

User.hasMany(Message, { foreignKey: "senderId" });
Message.belongsTo(User, { foreignKey: "senderId" });

// Self-referential: reply-to chain (WhatsApp-style quoted messages)
Message.belongsTo(Message, { foreignKey: "replyTo", as: "repliedMessage" });

User.hasMany(ChatParticipant, {
  foreignKey: "userId",
  as: "chatParticipants",
});
ChatParticipant.belongsTo(User, { foreignKey: "userId", as: "user" });

// Meeting
MeetingUser.hasMany(Meeting, { foreignKey: "meetingUserId" });
Meeting.belongsTo(MeetingUser, { foreignKey: "meetingUserId" });

MeetingUser.hasMany(MeetingCompany, { foreignKey: "meetingUserId" });
MeetingCompany.belongsTo(MeetingUser, { foreignKey: "meetingUserId" });

MeetingUser.hasMany(MeetingImage, { foreignKey: "meetingUserId" });
MeetingImage.belongsTo(MeetingUser, { foreignKey: "meetingUserId" });

MeetingCompany.hasMany(Meeting, { foreignKey: "companyId" });
Meeting.belongsTo(MeetingCompany, { foreignKey: "companyId" });

Meeting.hasMany(MeetingImage, { foreignKey: "meetingId" });
MeetingImage.belongsTo(Meeting, { foreignKey: "meetingId" });

User.hasMany(Meeting, { foreignKey: "userId" });
Meeting.belongsTo(User, { foreignKey: "userId" });

// Category
Category.hasMany(SubCategory, {
  foreignKey: "CategoryId",
  as: "subCategories",
});
SubCategory.belongsTo(Category, {
  foreignKey: "CategoryId",
  as: "category",
});

// Quotations
User.hasMany(Quotations, { foreignKey: "userId" });
Quotations.belongsTo(User, { foreignKey: "userId" });

// User / Company
User.hasOne(Company, { foreignKey: "adminId", as: "company" });
Company.belongsTo(User, { foreignKey: "adminId", as: "admin" });
User.hasMany(Company, { foreignKey: "userId", as: "ownedCompanies" });
Company.belongsTo(User, { foreignKey: "userId", as: "owner" });

// Many-to-many: a manager can manage multiple companies, a company can have multiple managers
Company.belongsToMany(User, { through: CompanyManager, as: "managers", foreignKey: "companyId", otherKey: "managerId" });

// Subscription / billing — a tenant-root User (role='user') has many
// historical Subscription rows (trial + each renewal/upgrade); "only one
// LIVE row" is enforced at the service layer, not here. Each Subscription
// belongs to one SubscriptionPlan and has many Payment attempts.
User.hasMany(Subscription, { foreignKey: "userId", as: "subscriptions" });
Subscription.belongsTo(User, { foreignKey: "userId", as: "user" });
SubscriptionPlan.hasMany(Subscription, { foreignKey: "planId", as: "subscriptions" });
Subscription.belongsTo(SubscriptionPlan, { foreignKey: "planId", as: "plan" });
Subscription.hasMany(Payment, { foreignKey: "subscriptionId", as: "payments" });
Payment.belongsTo(Subscription, { foreignKey: "subscriptionId", as: "subscription" });
User.hasMany(Payment, { foreignKey: "userId", as: "payments" });
Payment.belongsTo(User, { foreignKey: "userId", as: "user" });
SubscriptionPlan.hasMany(Payment, { foreignKey: "planId", as: "payments" });
Payment.belongsTo(SubscriptionPlan, { foreignKey: "planId", as: "plan" });

// Access-management: an AccessExtensionRequest is made BY someone (usually
// the tenant owner, but a delegated admin could submit on the owner's
// behalf — see accessExtension.service.ts) FOR a tenant owner's own
// subscription, and reviewed BY a super_admin.
User.hasMany(AccessExtensionRequest, { foreignKey: "requestedByUserId", as: "extensionRequestsMade" });
AccessExtensionRequest.belongsTo(User, { foreignKey: "requestedByUserId", as: "requestedBy" });
User.hasMany(AccessExtensionRequest, { foreignKey: "ownerUserId", as: "extensionRequestsOwned" });
AccessExtensionRequest.belongsTo(User, { foreignKey: "ownerUserId", as: "owner" });
User.hasMany(AccessExtensionRequest, { foreignKey: "reviewedBy", as: "extensionRequestsReviewed" });
AccessExtensionRequest.belongsTo(User, { foreignKey: "reviewedBy", as: "reviewer" });
Subscription.hasMany(AccessExtensionRequest, { foreignKey: "subscriptionId", as: "extensionRequests" });
AccessExtensionRequest.belongsTo(Subscription, { foreignKey: "subscriptionId", as: "subscription" });
User.belongsToMany(Company, { through: CompanyManager, as: "managedCompanies", foreignKey: "managerId", otherKey: "companyId" });
CompanyManager.belongsTo(Company, { foreignKey: "companyId", as: "company" });
CompanyManager.belongsTo(User, { foreignKey: "managerId", as: "manager" });

// Many-to-many: an admin can administer multiple companies, a company can have multiple admins
Company.belongsToMany(User, { through: CompanyAdmin, as: "admins", foreignKey: "companyId", otherKey: "adminId" });
User.belongsToMany(Company, { through: CompanyAdmin, as: "administeredCompanies", foreignKey: "adminId", otherKey: "companyId" });
CompanyAdmin.belongsTo(Company, { foreignKey: "companyId", as: "company" });
CompanyAdmin.belongsTo(User, { foreignKey: "adminId", as: "admin" });

Company.hasMany(Branch, { foreignKey: "companyId", as: "branches" });
Branch.belongsTo(Company, { foreignKey: "companyId", as: "company" });

User.belongsTo(Branch, {
  foreignKey: "branchId",
  as: "branch",
});

Branch.hasMany(User, {
  foreignKey: "branchId",
  as: "branch",
});

// Full multi-branch allocation (admin/manager can hold several branches).
// User.branchId above remains the PRIMARY branch and is unchanged — this
// junction records the complete set. Aliases are deliberately distinct
// ("allocatedBranches"/"allocatedUsers") so nothing that already includes
// the singular "branch" association is affected.
User.belongsToMany(Branch, {
  through: UserBranch,
  as: "allocatedBranches",
  foreignKey: "userId",
  otherKey: "branchId",
});
Branch.belongsToMany(User, {
  through: UserBranch,
  as: "allocatedUsers",
  foreignKey: "branchId",
  otherKey: "userId",
});
UserBranch.belongsTo(User, { foreignKey: "userId", as: "user" });
UserBranch.belongsTo(Branch, { foreignKey: "branchId", as: "branch" });

// Keep the allocation junction in sync with User.branchId (the primary
// branch). Every path that assigns a branch — registration defaults, the
// bulk employee upload, direct profile edits — flows through the model, so
// hooking here means no caller has to remember to write the junction row,
// and a user defaulted to the head branch shows up as allocated to it
// immediately. Additive only: it never removes rows, so the multi-branch
// allocations made via the allocation API are left alone.
const syncPrimaryBranchAllocation = async (instance: any) => {
  const userId = Number(instance?.id);
  const branchId = instance?.branchId == null ? null : Number(instance.branchId);
  if (!userId || !branchId) return;
  try {
    await (UserBranch as any).findOrCreate({
      where: { userId, branchId },
      defaults: { userId, branchId },
    });
  } catch (err) {
    // Never let bookkeeping fail the user create/update itself.
    console.error("syncPrimaryBranchAllocation failed:", err);
  }
};

User.addHook("afterCreate", (instance: any) => syncPrimaryBranchAllocation(instance));
User.addHook("afterUpdate", (instance: any) => {
  if (typeof instance?.changed === "function" && !instance.changed("branchId")) return;
  return syncPrimaryBranchAllocation(instance);
});

Company.hasMany(Department, { foreignKey: "companyId", as: "departments" });
Department.belongsTo(Company, { foreignKey: "companyId", as: "company" });

Company.hasMany(Holiday, { foreignKey: "companyId", as: "holidays" });
Holiday.belongsTo(Company, { foreignKey: "companyId", as: "company" });

Company.hasMany(Shift, { foreignKey: "companyId", as: "shifts" });
Shift.belongsTo(Company, { foreignKey: "companyId", as: "company" });

// Per-employee shift/department assignment — needed so the attendance
// engine can resolve "this employee's assigned shift" instead of using a
// hardcoded default for everyone (see AttendancePunchIn/PunchOut).
User.belongsTo(Shift, { foreignKey: "shiftId", as: "shift" });
Shift.hasMany(User, { foreignKey: "shiftId", as: "employees" });

// FIX: this pair was commented out while a different pair further down
// (User.hasOne(Department, { foreignKey: "userId" }) — see removal note near
// TaskComment associations) stood in under the SAME "department" alias,
// joining on Department.userId (an ownership stamp — "which tenant user
// created this department", mirrors Branch.adminId/managerId/userId) instead
// of the actual assignment column, User.departmentId. Every caller of
// GetProfile's `{ model: Department, as: "department" }` include therefore
// resolved a department this user happens to administratively own — null for
// almost everyone — instead of the department they belong to.
User.belongsTo(Department, { foreignKey: "departmentId", as: "department" });
Department.hasMany(User, { foreignKey: "departmentId", as: "employees" });

Company.hasMany(CompanyLeave, { foreignKey: "companyId", as: "companyLeaves" });
CompanyLeave.belongsTo(Company, { foreignKey: "companyId", as: "company" });

Company.hasMany(CompanyBank, { foreignKey: "companyId", as: "companyBanks" });
CompanyBank.belongsTo(Company, { foreignKey: "companyId", as: "company" });

// RBAC Associations
// Permission ↔ UserPermission
Permission.hasMany(UserPermission, { foreignKey: "permissionId", as: "userPermissions" });
UserPermission.belongsTo(Permission, { foreignKey: "permissionId", as: "permission" });

// User ↔ UserPermission (receiver)
User.hasMany(UserPermission, { foreignKey: "userId", as: "assignedPermissions" });
UserPermission.belongsTo(User, { foreignKey: "userId", as: "permissionHolder" });

// User ↔ UserPermission (granter)
User.hasMany(UserPermission, { foreignKey: "grantedBy", as: "grantedPermissions" });
UserPermission.belongsTo(User, { foreignKey: "grantedBy", as: "permissionGranter" });

// Company ↔ UserPermission
Company.hasMany(UserPermission, { foreignKey: "companyId", as: "companyUserPermissions" });
UserPermission.belongsTo(Company, { foreignKey: "companyId", as: "company" });
// Notification associations
// constraints: false prevents Sequelize alter:true from generating invalid
// "ALTER COLUMN SET DEFAULT NULL REFERENCES ..." SQL on PostgreSQL.
// FK constraints are added manually in fixConstraints() instead.
User.hasMany(Notification, { foreignKey: "receiverId", as: "receivedNotifications", constraints: false });
Notification.belongsTo(User, { foreignKey: "receiverId", as: "receiver", constraints: false });

User.hasMany(Notification, { foreignKey: "senderId", as: "sentNotifications", constraints: false });
Notification.belongsTo(User, { foreignKey: "senderId", as: "sender", constraints: false });

// Task associations
User.hasMany(Task, { foreignKey: "assignedTo", as: "assignedTasks", constraints: false });
Task.belongsTo(User, { foreignKey: "assignedTo", as: "assignee", constraints: false });

User.hasMany(Task, { foreignKey: "assignedBy", as: "createdTasks", constraints: false });
Task.belongsTo(User, { foreignKey: "assignedBy", as: "creator", constraints: false });

Company.hasMany(Task, { foreignKey: "companyId", as: "tasks", constraints: false });
Task.belongsTo(Company, { foreignKey: "companyId", as: "company", constraints: false });

// TaskHistory associations
Task.hasMany(TaskHistory, { foreignKey: "taskId", as: "history", constraints: false });
TaskHistory.belongsTo(Task, { foreignKey: "taskId", as: "task", constraints: false });

User.hasMany(TaskHistory, { foreignKey: "changedBy", as: "taskChanges", constraints: false });
TaskHistory.belongsTo(User, { foreignKey: "changedBy", as: "changedByUser", constraints: false });

// TaskComment associations
Task.hasMany(TaskComment, { foreignKey: "taskId", as: "comments", constraints: false });
TaskComment.belongsTo(Task, { foreignKey: "taskId", constraints: false });

User.hasMany(TaskComment, { foreignKey: "userId", as: "taskComments", constraints: false });
TaskComment.belongsTo(User, { foreignKey: "userId", as: "author", constraints: false });

// Announcement associations
Announcement.hasMany(AnnouncementRecipient, { foreignKey: "announcementId", as: "recipients", constraints: false });
AnnouncementRecipient.belongsTo(Announcement, { foreignKey: "announcementId", as: "announcement", constraints: false });

User.hasMany(Announcement, { foreignKey: "createdBy", as: "createdAnnouncements", constraints: false });
Announcement.belongsTo(User, { foreignKey: "createdBy", as: "creator", constraints: false });

User.hasMany(AnnouncementRecipient, { foreignKey: "recipientId", as: "announcementRecipientRows", constraints: false });
AnnouncementRecipient.belongsTo(User, { foreignKey: "recipientId", as: "recipient", constraints: false });
// Removed: User.hasOne(Department, { foreignKey: "userId", as: "department" })
// and Department.belongsTo(User, { foreignKey: "userId", as: "user" }) — wrong
// relationship, see the FIX note above User.belongsTo(Department, ...).
// Department.userId is an ownership stamp (which tenant user created this
// department), unrelated to which department a user is assigned to.




/**
 * 🛠️ MANUAL MIGRATION HELPER
 * This ensures the 'meeting_user_id' column exists in essential tables. 
 * This is needed because standard sync({ alter: true }) sometimes fails on AWS 
 * to add new columns to existing tables.
 */
const ensureColumns = async (sequelize: Sequelize) => {
  const tableConfigs = [
    {
      tableName: "meeting_companies",

      columns: [
        { name: "meeting_user_id", type: "INTEGER" },
        { name: "company_name", type: "VARCHAR(255)" },
        { name: "person_name", type: "VARCHAR(255)" },
        { name: "mobile_number", type: "VARCHAR(255)" },
        { name: "company_email", type: "VARCHAR(255)" },
        { name: "customer_type", type: "VARCHAR(255)" },
        { name: "gst_number", type: "VARCHAR(255)" },
        { name: "quotation_number", type: "VARCHAR(255)" },
        { name: "state", type: "VARCHAR(255)" },
        { name: "city", type: "VARCHAR(255)" },
        { name: "country", type: "VARCHAR(255)" },
        { name: "remarks", type: "TEXT" },
        { name: "address", type: "TEXT" },
      ],
    },
    {
      tableName: "meetings",
      columns: [
        { name: "user_id", type: "INTEGER" },
        { name: "company_id", type: "INTEGER" },
        { name: "meeting_user_id", type: "INTEGER" },
        { name: "category_id", type: "INTEGER" },
        { name: "meeting_purpose", type: "VARCHAR(255)" },
        { name: "scheduled_time", type: "TIMESTAMP" },
        { name: "meeting_time_in", type: "TIMESTAMP" },
        { name: "meeting_time_out", type: "TIMESTAMP" },
        { name: "total_distance", type: "VARCHAR(255)" },
        { name: "leg_distance", type: "VARCHAR(255)" },
        { name: "status", type: "VARCHAR(50)" },
        { name: "latitude_in", type: "VARCHAR(255)" },
        { name: "longitude_in", type: "VARCHAR(255)" },
        { name: "latitude_out", type: "VARCHAR(255)" },
        { name: "longitude_out", type: "VARCHAR(255)" },
      ],
    },
    {
      tableName: "meeting_images",
      columns: [{ name: "meeting_user_id", type: "INTEGER" }],
    },
    {
      tableName: "meeting_users",
      columns: [
        { name: "user_id", type: "INTEGER" },
        { name: "customer_type", type: "VARCHAR(255)" },
        { name: "address", type: "TEXT" },
      ],
    },
    {
      tableName: "shifts",
      columns: [
        { name: "shiftName", type: "VARCHAR(255)" },
        { name: "shiftCode", type: "VARCHAR(255)" },
        { name: "startTime", type: "TIME" },
        { name: "endTime", type: "TIME" },
        { name: "adminId", type: "INTEGER" },
        { name: "managerId", type: "INTEGER" },
        { name: "userId", type: "INTEGER" },
        { name: "companyId", type: "INTEGER" },
        { name: "branchId", type: "INTEGER" },
      ],
    },
    {
      // ✅ Companies table: ensure 'adminId' and 'managerId' columns exist
      // These were added to the model but the AWS DB doesn't have them yet
      // because Sequelize's alter:true sync failed to add them automatically.
      tableName: "companies",
      columns: [
        { name: "adminId", type: "INTEGER" },
        { name: "managerId", type: "INTEGER" },
        { name: "legalName", type: "VARCHAR(255)" },
        { name: "registrationNo", type: "VARCHAR(255)" },
        { name: "companyEmail", type: "VARCHAR(255)" },
        { name: "companyPhone", type: "VARCHAR(255)" },
      ],
    },
    {
      tableName: "users",
      columns: [
        { name: "otp", type: "VARCHAR(255)" },
        { name: "otpExpiry", type: "TIMESTAMP WITH TIME ZONE" },
        { name: "tenantId", type: "INTEGER" },
        { name: "lastLoginCompanyId", type: "INTEGER" },
        { name: "branchId", type: "INTEGER" },
        { name: "shiftId", type: "INTEGER" },
        { name: "departmentId", type: "INTEGER" },
      ],
    },
    {
      tableName: "quotations",
      columns: [
        { name: "branchId", type: "INTEGER" },
      ],
    },
    {
      tableName: "sub_categories",
      columns: [
        { name: "tally_guid", type: "VARCHAR(255)" },
        { name: "baseUnit", type: "VARCHAR(255)" },
        { name: "secondaryUnit", type: "VARCHAR(255)" },
      ],
    },
    {
      tableName: "meeting_users",
      columns: [
        { name: "tally_guid", type: "VARCHAR(255)" },
        // Client mobile dialling code; existing clients are Indian (+91).
        { name: "country_code", type: "VARCHAR(8) DEFAULT '+91'" },
      ],
    },
    {
      tableName: "messages",
      columns: [
        { name: "mediaUrl", type: "TEXT" },
        { name: "mediaType", type: "VARCHAR(50)" },
        { name: "fileName", type: "VARCHAR(255)" },
        { name: "replyTo", type: "INTEGER" },
        { name: "status", type: "VARCHAR(10) DEFAULT 'unseen'" },
      ],
    },
    {
      // ✅ company_leaves: compOffBalance/casualLeaveBalance/sickLeaveBalance were
      // added to the CompanyLeave model but never patched into the live DB table.
      tableName: "company_leaves",
      columns: [
        { name: "compOffBalance", type: "INTEGER DEFAULT 0" },
        { name: "casualLeaveBalance", type: "INTEGER DEFAULT 0" },
        { name: "sickLeaveBalance", type: "INTEGER DEFAULT 0" },
      ],
    },
    {
      tableName: "repost",
      columns: [
        { name: "tallyGuid", type: "VARCHAR(255)" },
      ],
    },
    {
      // ✅ shifts: fullDayHours/nightShift/breakMinutes/workingHours/
      // lateMarkAfter/halfDayAfter were added to the Shift model but never
      // patched into the live DB table (fullDayHours/nightShift were missing
      // entirely, which made every addShift insert fail).
      tableName: "shifts",
      columns: [
        { name: "fullDayHours", type: "INTEGER" },
        { name: "nightShift", type: "BOOLEAN" },
        { name: "breakMinutes", type: "INTEGER DEFAULT 0" },
        { name: "workingHours", type: "FLOAT DEFAULT 8" },
        { name: "lateMarkAfter", type: "INTEGER DEFAULT 0" },
        { name: "halfDayAfter", type: "INTEGER DEFAULT 0" },
      ],
    },
    {
      // ✅ attendance: dayType was added to the Attendance model but never
      // patched into the live DB table. Set at punch-out from working_hours.
      tableName: "attendance",
      columns: [
        { name: "dayType", type: "VARCHAR(20)" },
      ],
    },
  ];


  for (const config of tableConfigs) {
    // 1️⃣ Ensure Table Exists (Emergency fallback for missing tables)
    if (config.tableName === "shifts") {
      try {
        await sequelize.query(`
          CREATE TABLE IF NOT EXISTS "shifts" (
            "id" SERIAL PRIMARY KEY,
            "shiftName" VARCHAR(255),
            "shiftCode" VARCHAR(255),
            "startTime" TIME,
            "endTime" TIME,
            "adminId" INTEGER,
            "managerId" INTEGER,
            "userId" INTEGER,
            "companyId" INTEGER,
            "branchId" INTEGER,
            "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
          );
        `);
        
      } catch (err) {
        console.error(`❌ Error creating table shifts:`, err);
      }
    }

    // 2️⃣ Ensure Columns Exist
    for (const column of config.columns) {
      try {
        await sequelize.query(`
          ALTER TABLE "${config.tableName}" 
          ADD COLUMN IF NOT EXISTS "${column.name}" ${column.type};
        `);
      
      } catch (err) {
        console.error(`❌ Error checking/adding ${column.name} to ${config.tableName}:`, err);
      }
    }
  }

  // 3️⃣ Remove Unique Constraints to allow duplicates (as requested)
  const constraintsToDrop = [
    { table: "shifts", constraint: "shifts_shiftCode_key" },
    { table: "branches", constraint: "branches_branchCode_key" },
    { table: "departments", constraint: "departments_deptCode_key" },
    { table: "holidays", constraint: "holidays_holidayDate_key" },
  ];

  for (const item of constraintsToDrop) {
    try {
      await sequelize.query(`ALTER TABLE "${item.table}" DROP CONSTRAINT IF EXISTS "${item.constraint}";`);

    } catch (err) {
      // Ignore if doesn't exist
    }
  }

  // ✅ Ensure company_managers junction table exists (many-to-many: company ↔ manager)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "company_managers" (
        "id" SERIAL PRIMARY KEY,
        "companyId" INTEGER NOT NULL,
        "managerId" INTEGER NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "company_managers_unique" UNIQUE ("companyId", "managerId")
      );
    `);
  } catch (err) {
    console.error(`❌ Error creating table company_managers:`, err);
  }

  // ✅ Ensure user_branches junction table exists (many-to-many: user ↔ branch)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "user_branches" (
        "id" SERIAL PRIMARY KEY,
        "userId" INTEGER NOT NULL,
        "branchId" INTEGER NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "user_branches_unique" UNIQUE ("userId", "branchId")
      );
    `);
    // Backfill from the existing single-branch column so every already-
    // assigned user shows up in the junction immediately — otherwise the
    // new allocation APIs would report existing staff as having no branch.
    await sequelize.query(`
      INSERT INTO "user_branches" ("userId", "branchId", "createdAt", "updatedAt")
      SELECT u."id", u."branchId", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      FROM "users" u
      WHERE u."branchId" IS NOT NULL
      ON CONFLICT ("userId", "branchId") DO NOTHING;
    `);
  } catch (err) {
    console.error(`❌ Error creating table user_branches:`, err);
  }

  // ✅ Ensure company_banks table exists (new table added to model)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "company_banks" (
        "id" SERIAL PRIMARY KEY,
        "companyId" INTEGER NOT NULL,
        "branchId" INTEGER,
        "userId" INTEGER NOT NULL,
        "bankAccountHolder" VARCHAR(255) NOT NULL,
        "bankName" VARCHAR(255) NOT NULL,
        "bankAccountNumber" VARCHAR(255) NOT NULL,
        "bankIfsc" VARCHAR(255) NOT NULL,
        "bankBranchName" VARCHAR(255),
        "bankAccountType" VARCHAR(255),
        "bankMicr" VARCHAR(255),
        "upiId" VARCHAR(255),
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    
  } catch (err) {
    console.error(`❌ Error creating table company_banks:`, err);
  }

  // ✅ Ensure employee_leave_balances table exists (per-employee yearly leave balance)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "employee_leave_balances" (
        "id" SERIAL PRIMARY KEY,
        "employeeId" INTEGER NOT NULL,
        "companyId" INTEGER,
        "branchId" INTEGER,
        "year" INTEGER NOT NULL,
        "casualLeaveAllocated" INTEGER DEFAULT 0,
        "casualLeaveUsed" INTEGER DEFAULT 0,
        "sickLeaveAllocated" INTEGER DEFAULT 0,
        "sickLeaveUsed" INTEGER DEFAULT 0,
        "paidLeaveAllocated" INTEGER DEFAULT 0,
        "paidLeaveUsed" INTEGER DEFAULT 0,
        "assignedBy" INTEGER,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "employee_leave_balances_employee_year_unique" UNIQUE ("employeeId", "year")
      );
    `);

  } catch (err) {
    console.error(`❌ Error creating table employee_leave_balances:`, err);
  }

  // ✅ Ensure invoices table exists (auto sync sometimes fails)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "invoices" (
        "id" SERIAL PRIMARY KEY,
        "userId" INTEGER NOT NULL,
        "companyId" INTEGER NOT NULL,
        "quotationId" INTEGER,
        "invoice" JSON,
        "status" VARCHAR(50) DEFAULT 'draft',
        "invoiceNumber" VARCHAR(255) NOT NULL,
        "customerName" VARCHAR(255),
        "quotationNumber" VARCHAR(255),
        "quotationDate" TIMESTAMP WITH TIME ZONE,
        "dueDate" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

  } catch (err) {
    console.error(`❌ Error creating table invoices:`, err);
  }

  // ✅ Ensure notifications table exists
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "notifications" (
        "id" SERIAL PRIMARY KEY,
        "receiverId" INTEGER NOT NULL,
        "senderId" INTEGER,
        "type" VARCHAR(100) NOT NULL DEFAULT 'system',
        "title" VARCHAR(255) NOT NULL,
        "body" TEXT NOT NULL,
        "data" JSONB,
        "isRead" BOOLEAN DEFAULT FALSE,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

  } catch (err) {
    console.error(`❌ Error creating table notifications:`, err);
  }

  // ✅ Ensure record_sales table exists
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "record_sales" (
        "id" SERIAL PRIMARY KEY,
        "customerName" VARCHAR(255) NOT NULL,
        "productDescription" TEXT NOT NULL,
        "saleAmount" FLOAT NOT NULL,
        "remarks" TEXT,
        "paymentReceived" BOOLEAN DEFAULT FALSE,
        "userId" INTEGER NOT NULL,
        "companyId" INTEGER NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

  } catch (err) {
    console.error(`❌ Error creating table record_sales:`, err);
  }

  // ✅ Ensure contact_queries table exists (public "Contact Us" landing form)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "contact_queries" (
        "id" SERIAL PRIMARY KEY,
        "name" VARCHAR(255) NOT NULL,
        "email" VARCHAR(255) NOT NULL,
        "companyName" VARCHAR(255),
        "subject" VARCHAR(255) NOT NULL,
        "message" TEXT NOT NULL,
        "status" VARCHAR(50) NOT NULL DEFAULT 'new',
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

  } catch (err) {
    console.error(`❌ Error creating table contact_queries:`, err);
  }

  // ✅ Ensure repost table exists
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "repost" (
        "id" SERIAL PRIMARY KEY,
        "date" VARCHAR(255) NOT NULL,
        "reference_no" VARCHAR(255) NOT NULL,
        "customer_name" VARCHAR(255) NOT NULL,
        "opening_amount" DECIMAL(10, 2) NOT NULL,
        "pending_amount" DECIMAL(10, 2) NOT NULL,
        "due_on" TIMESTAMP WITH TIME ZONE NOT NULL,
        "overdue_days" INTEGER NOT NULL,
        "status" VARCHAR(50) DEFAULT 'draft',
        "userId" INTEGER,
        "companyId" INTEGER,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

  } catch (err) {
    console.error(`❌ Error creating table repost:`, err);
  }

  // ✅ Ensure permissions table exists (RBAC master table)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "permissions" (
        "id" SERIAL PRIMARY KEY,
        "module" VARCHAR(100) NOT NULL,
        "action" VARCHAR(100) NOT NULL,
        "description" TEXT,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "idx_permissions_module_action" UNIQUE ("module", "action")
      );
    `);
  } catch (err) {
    console.error(`❌ Error creating table permissions:`, err);
  }

  // ✅ Ensure user_permissions table exists (RBAC user assignments)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "user_permissions" (
        "id" SERIAL PRIMARY KEY,
        "userId" INTEGER NOT NULL,
        "permissionId" INTEGER NOT NULL,
        "companyId" INTEGER NOT NULL,
        "grantedBy" INTEGER NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "idx_user_perm_unique" UNIQUE ("userId", "permissionId", "companyId")
      );
    `);
  } catch (err) {
    console.error(`❌ Error creating table user_permissions:`, err);
  }

  // ✅ Ensure tasks table exists (task management)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "tasks" (
        "id" SERIAL PRIMARY KEY,
        "title" VARCHAR(255) NOT NULL,
        "description" TEXT,
        "status" VARCHAR(50) NOT NULL DEFAULT 'todo',
        "priority" VARCHAR(50) NOT NULL DEFAULT 'medium',
        "dueDate" TIMESTAMP WITH TIME ZONE,
        "assignedTo" INTEGER,
        "assignedBy" INTEGER NOT NULL,
        "companyId" INTEGER NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
  } catch (err) {
    console.error(`❌ Error creating table tasks:`, err);
  }

  // ✅ Ensure task_history table exists (audit trail)
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "task_history" (
        "id" SERIAL PRIMARY KEY,
        "taskId" INTEGER NOT NULL,
        "changedBy" INTEGER NOT NULL,
        "field" VARCHAR(100) NOT NULL,
        "oldValue" TEXT,
        "newValue" TEXT,
        "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
  } catch (err) {
    console.error(`❌ Error creating table task_history:`, err);
  }
};




/**
 * 🛠️ MANUAL CONSTRAINT FIX
 * Since we moved meeting data to 'meeting_companies', we must update the 
 * foreign key constraints in your existing tables. 
 */
const fixConstraints = async (sequelize: Sequelize) => {
  try {
    // 1️⃣ Point 'meetings' to the correct 'meeting_companies' table
    await sequelize.query(`
      ALTER TABLE "meetings" DROP CONSTRAINT IF EXISTS "meetings_company_id_fkey";
      ALTER TABLE "meetings" ADD CONSTRAINT "meetings_company_id_fkey" 
      FOREIGN KEY ("company_id") REFERENCES "meeting_companies" ("id") 
      ON DELETE CASCADE ON UPDATE CASCADE;
    `);

    // 2️⃣ Ensure 'meetings' points to correct 'users' and 'meeting_users'
    await sequelize.query(`
      ALTER TABLE "meetings" DROP CONSTRAINT IF EXISTS "meetings_user_id_fkey";
      ALTER TABLE "meetings" ADD CONSTRAINT "meetings_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE;

      ALTER TABLE "meetings" DROP CONSTRAINT IF EXISTS "meetings_meeting_user_id_fkey";
      ALTER TABLE "meetings" ADD CONSTRAINT "meetings_meeting_user_id_fkey"
      FOREIGN KEY ("meeting_user_id") REFERENCES "meeting_users" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
    `);

    // 3️⃣ Notification FK constraints (managed manually — not via Sequelize alter:true)
    await sequelize.query(`
      ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_receiverId_fkey";
      ALTER TABLE "notifications" ADD CONSTRAINT "notifications_receiverId_fkey"
      FOREIGN KEY ("receiverId") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

      ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_senderId_fkey";
      ALTER TABLE "notifications" ADD CONSTRAINT "notifications_senderId_fkey"
      FOREIGN KEY ("senderId") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
    `);

  } catch (err) {
    console.error("❌ Error fixing constraints:", err);
  }
};

/**
 * 🛠️ DATA INTEGRITY HELPER
 * Ensures that all 'companyId' references in child tables are valid.
 * If a 'companyId' points to a non-existent company, it sets it to NULL.
 * This prevents Foreign Key constraint violations during sync.
 */
const ensureDataIntegrity = async (sequelize: Sequelize) => {
  const tables = ["departments", "branches", "shifts", "holidays", "invoices", "company_leaves", "company_banks"];

  for (const table of tables) {
    try {
      // 1️⃣ Check if table and companyId column exist before running update
      const [results]: any = await sequelize.query(`
        SELECT column_name 
        FROM information_schema.columns 
        WHERE table_name = '${table}' AND column_name = 'companyId';
      `);

      if (results.length > 0) {
        await sequelize.query(`
          DELETE FROM "${table}" 
          WHERE "companyId" IS NOT NULL 
          AND "companyId" NOT IN (SELECT "id" FROM "companies");
        `);
        
      }

      // 2️⃣ Handle Invoices specific data integrity (status ENUM conversion)
      if (table === "invoices") {
        const [statusCols]: any = await sequelize.query(`
          SELECT column_name, data_type 
          FROM information_schema.columns 
          WHERE table_name = 'invoices' AND column_name = 'status';
        `);

        if (statusCols.length > 0) {
          // If the status column is not already an ENUM, sanitize it
          // In Postgres, ENUM types often show up as 'USER-DEFINED' in information_schema
          const colInfo = statusCols[0];
          if (colInfo.data_type === 'character varying' || colInfo.data_type === 'text') {
            await sequelize.query(`UPDATE "invoices" SET "status" = 'draft' WHERE "status" IS NULL OR "status" NOT IN ('draft', 'sent', 'accepted', 'rejected')`);

            await sequelize.query(`DO $$ BEGIN CREATE TYPE "public"."enum_invoices_status" AS ENUM('draft', 'sent', 'accepted', 'rejected'); EXCEPTION WHEN duplicate_object THEN null; END $$`);

            // Drop default before type conversion — PostgreSQL cannot auto-cast string default to ENUM
            await sequelize.query(`ALTER TABLE "invoices" ALTER COLUMN "status" DROP DEFAULT`);

            await sequelize.query(`ALTER TABLE "invoices" ALTER COLUMN "status" TYPE "public"."enum_invoices_status" USING ("status"::"public"."enum_invoices_status")`);

            await sequelize.query(`ALTER TABLE "invoices" ALTER COLUMN "status" SET DEFAULT 'draft'::"public"."enum_invoices_status"`);
          }
        }
      }
    } catch (err) {
      console.error(`❌ Error during data integrity check for ${table}:`, err);
    }
  }

  // 3️⃣ Notifications type column: convert VARCHAR → ENUM before sync({ alter: true })
  try {
    const [typeCols]: any = await sequelize.query(`
      SELECT data_type
      FROM information_schema.columns
      WHERE table_name = 'notifications' AND column_name = 'type';
    `);

    if (typeCols.length > 0 && (typeCols[0].data_type === 'character varying' || typeCols[0].data_type === 'text')) {
      await sequelize.query(`
        UPDATE "notifications"
        SET "type" = 'system'
        WHERE "type" IS NULL OR "type" NOT IN ('chat', 'task', 'meeting', 'system', 'other');

        ALTER TABLE "notifications" ALTER COLUMN "type" DROP DEFAULT;

        DO $$ BEGIN
          CREATE TYPE "public"."enum_notifications_type" AS ENUM('chat', 'task', 'meeting', 'system', 'other');
        EXCEPTION WHEN duplicate_object THEN null;
        END $$;

        ALTER TABLE "notifications"
        ALTER COLUMN "type" TYPE "public"."enum_notifications_type"
        USING ("type"::"public"."enum_notifications_type");

        ALTER TABLE "notifications" ALTER COLUMN "type" SET DEFAULT 'system';
      `);
      console.log('✅ Converted notifications.type from VARCHAR to ENUM');
    }
  } catch (err) {
    console.error('❌ Error converting notifications.type to ENUM:', err);
  }

  // repost.status column: convert VARCHAR → ENUM before sync({ alter: true })
  try {
    const [repostStatusCols]: any = await sequelize.query(`
      SELECT data_type
      FROM information_schema.columns
      WHERE table_name = 'repost' AND column_name = 'status';
    `);

    if (repostStatusCols.length > 0 && (repostStatusCols[0].data_type === 'character varying' || repostStatusCols[0].data_type === 'text')) {
      await sequelize.query(`
        UPDATE "repost"
        SET "status" = 'draft'
        WHERE "status" IS NULL OR "status" NOT IN ('draft', 'imported', 'sent', 'accepted', 'rejected', 'cancelled', 'deleted');

        ALTER TABLE "repost" ALTER COLUMN "status" DROP DEFAULT;

        DO $$ BEGIN
          CREATE TYPE "public"."enum_repost_status" AS ENUM('draft', 'imported', 'sent', 'accepted', 'rejected', 'cancelled', 'deleted');
        EXCEPTION WHEN duplicate_object THEN null;
        END $$;

        ALTER TABLE "repost"
        ALTER COLUMN "status" TYPE "public"."enum_repost_status"
        USING ("status"::"public"."enum_repost_status");

        ALTER TABLE "repost" ALTER COLUMN "status" SET DEFAULT 'draft';
      `);
      console.log('✅ Converted repost.status from VARCHAR to ENUM');
    }

    // Add missing enum values to existing enum_repost_status if already an ENUM
    await sequelize.query(`
      DO $$ BEGIN
        ALTER TYPE "public"."enum_repost_status" ADD VALUE IF NOT EXISTS 'cancelled';
        ALTER TYPE "public"."enum_repost_status" ADD VALUE IF NOT EXISTS 'deleted';
      EXCEPTION WHEN others THEN null;
      END $$;
    `);
  } catch (err) {
    console.error('❌ Error converting repost.status to ENUM:', err);
  }

  // Table Sanitization (fix NULL values for NOT NULL columns)
  try {
    // Sanitize Companies table
    await sequelize.query(`
      UPDATE "companies" 
      SET "legalName" = "companyName" 
      WHERE "legalName" IS NULL;

      UPDATE "companies" 
      SET "registrationNo" = 'N/A' 
      WHERE "registrationNo" IS NULL;

      UPDATE "companies" 
      SET "companyEmail" = 'unknown@example.com' 
      WHERE "companyEmail" IS NULL;

      UPDATE "companies" 
      SET "companyPhone" = '0000000000' 
      WHERE "companyPhone" IS NULL;
    `);
    console.log(`✅ Sanitized mandatory fields in companies table`);

    // Sanitize Meetings table
    await sequelize.query(`
      DELETE FROM "meetings" 
      WHERE "user_id" IS NULL 
      OR "company_id" IS NULL;
    `);
    console.log(`✅ Cleaned up orphaned records from meetings table`);
  } catch (err) {
    console.error(`❌ Error during table sanitization:`, err);
  }
};

// ===== DB CONNECTION =====


export const connectDB = async () => {
  try {
   

    // 1️⃣ Run manual migration for specific missing columns
    await ensureColumns(sequelize);

    // 2️⃣ Fix foreign key constraints for meeting tables
    await fixConstraints(sequelize);

    // 3️⃣ Ensure data integrity (orphaned companyId cleanup)
    await ensureDataIntegrity(sequelize);

    // 4️⃣ Standard Sequelize sync
    await sequelize.authenticate();
    // await sequelize.sync({ alter: true });

    // 5️⃣ Seed RBAC permissions table (idempotent — safe every boot)
    const { seedPermissions, backfillManagerSalePersonPermissions, backfillDocumentPermissions } = await import("./seedPermissions");
    await seedPermissions();
    await backfillManagerSalePersonPermissions();
    await backfillDocumentPermissions();

  } catch (err) {
    console.error("❌ DB error:", err);
  }
};

// ===== EXPORTS =====
export {
  SalesPersonTravelLog,
  sequelize,
  User,
  Category,
  SubCategory,
  Meeting,
  Device,
  Attendance,
  Leave,
  Expense,
  ExpenseImage,
  ChatRoom,
  ChatParticipant,
  Message,
  MeetingImage,
  MeetingCompany,
  MeetingUser,
  Quotations,
  Company,
  CompanyManager,
  CompanyAdmin,
  Branch,
  UserBranch,
  Shift,
  Department,
  Holiday,
  CompanyLeave,
  EmployeeLeaveBalance,
  EmployeeLeaveTypeBalance,
  CompanyBank,
  Invoices,
  RecordSales,
  // RBAC
  Permission,
  UserPermission,
  Notification,
  Report,
  Task,
  TaskHistory,
  TaskComment,
  ContactQuery,
  UserGeoFencing,
  AttendanceTrustedDevice,
  AttendanceDeviceChangeRequest,
  AttendanceAuditLog,
  RefreshSession,
  AttendanceRegularization,
  CompanyVehicleAllowanceRate,
  UserVehicleAllowanceRate,
  TenantSetupStatus,
  CompanySetupStatus,
  SetupAuditLog,
  EmployeeExtraDetails,
  EmployeeBankAccount,
  Announcement,
  AnnouncementRecipient,
  SubscriptionPlan,
  SubscriptionAddon,
  Subscription,
  Payment,
  AccessExtensionRequest,
  AccessAuditLog,
  TallyMaster,
};