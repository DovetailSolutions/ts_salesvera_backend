import { Router } from "express";
const router = Router();
import * as AdminController from "../controller/admin";
import * as UserController from "../controller/user";
import * as NotificationController from "../controller/notification";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission, checkInvoiceCreatePermission, checkInvoiceUpdatePermission, checkInvoiceViewPermission } from "../../config/checkPermission";
import { authorizeRoles, ADMIN_ONLY, ADMIN_AND_MANAGER } from "../middlewear/rbac";
import getUploadMiddleware from "../../config/fileUploads";
const meeting = getUploadMiddleware("image");
const expense = getUploadMiddleware("expense");
const csv = getUploadMiddleware("csv")

// Auth routes (register/login/logout/getProfile/updateProfile/
// updatepassword/forgot-password/verify-otp/reset-password) now live in
// src/modules/auth/, mounted in server.ts — same URL paths as before.
// Both /admin/mysaleperson (web) and /api/mysaleperson (mobile, user.ts
// router) now serve the exact same handler — they used to be two
// independently-maintained copies that drifted apart (this one had no
// company scoping and no ownership check on an arbitrary managerId).
router.get(
  "/mysaleperson",
  tokenCheck,
  AdminController.authorizeManagerSalePersonAction("view"),
  UserController.MySalePerson
);
router.post('/assign-salesman',tokenCheck, AdminController.assignSalesman);
router.post("/addcategory", tokenCheck, AdminController.AddCategory);
router.get("/getcategory", tokenCheck, AdminController.getcategory);
router.get("/getcategory-with-subcategories", tokenCheck, AdminController.getCategoryWithSubCategories);
router.get("/getcategoy/:id", tokenCheck, AdminController.categoryDetails);
router.patch("/updatecategory/:id", tokenCheck, AdminController.UpdateCategory);
router.delete("/deletecategory/:id", tokenCheck, AdminController.DeleteCategory);
router.post("/bulk-upload",tokenCheck,csv.single("csv"),AdminController.BulkUploads)
router.post(
  "/bulk-add-saleperson",
  tokenCheck,
  authorizeRoles(...ADMIN_AND_MANAGER),
  AdminController.authorizeManagerSalePersonAction("bulk_create"),
  csv.single("csv"),
  AdminController.BulkAddSalePerson
)
// Attendance routes (get-attendance/mark-attendance-present/
// bulk-mark-attendance/user-attendance/attendance-book) now live in
// src/modules/attendance/, mounted in server.ts — same URL paths as before.
// Leave routes (cancel-leave-and-mark-present/approved-leave/get-leave-list/
// leave-request-today/assign-leave-balance/leave-balance-list/
// leave-balance/:employeeId/user-leave/getown-leave/add-leave/get-leave/
// get-leave/:id/update-leave/:id) now live in src/modules/leave/, mounted
// in server.ts — same URL paths as before.
// FIX: expense routes now require explicit permissions.
// FIX: create routes now gated by authorizeCreateExpense — admin/super_admin
// hard-blocked from submitting their own expense claims (see that function
// in user.ts controller), same shape as attendance regularization's
// authorizeCreateRegularization.
router.post(
  "/addexpance",
  tokenCheck,
  UserController.authorizeCreateExpense,
  expense.any(),
  UserController.CreateExpense
);
router.post(
  "/addexpense",
  tokenCheck,
  UserController.authorizeCreateExpense,
  expense.any(),
  UserController.CreateExpense
);
router.post(
  "/expense",
  tokenCheck,
  UserController.authorizeCreateExpense,
  expense.any(),
  UserController.CreateExpense
);
router.get("/getexpense",       tokenCheck, checkPermission("expense", "view"),    AdminController.GetExpense);
router.get("/getexpance",       tokenCheck, checkPermission("expense", "view"),    AdminController.GetExpense);
router.get("/get-expense",       tokenCheck, checkPermission("expense", "view"),    AdminController.GetExpense);
router.get("/export-expense",    tokenCheck, checkPermission("expense", "view"),    AdminController.ExportExpense);
router.get("/admin-manager",tokenCheck,AdminController.test);
// User Management page: admin/super_admin toggle controlling whether a
// employee's own GET /api/getprofile includes the company's full branch
// list (default off).
router.patch("/users/:userId/branch-visibility", tokenCheck, authorizeRoles("super_admin", "admin"), AdminController.UpdateBranchVisibility);
// Web / mobile / both login channel for a manager or employee (admin, owner, super_admin).
router.patch("/users/:userId/attendance-access", tokenCheck, authorizeRoles("super_admin", "admin", "user"), AdminController.UpdateAttendanceAccess);
// Is the caller's company connected to Tally (then employees/managers see only
// the main branch and the Branch List toggles are locked)? See shared/tallyBranchLock.ts.
router.get("/branch-visibility-mode", tokenCheck, authorizeRoles("super_admin", "admin", "user", "manager"), AdminController.GetBranchVisibilityMode);
router.patch('/approved-expense', tokenCheck, checkPermission("expense", "approve"), AdminController.UpdateExpense)
router.get('/user-expense', tokenCheck, checkPermission("expense", "view"), AdminController.userExpense)
router.post("/create-client", tokenCheck, AdminController.createClient);
router.post("/assign-meeting", tokenCheck, AdminController.assignMeeting);
// FIX: was missing tokenCheck entirely — added both tokenCheck and quotation:create.
router.post("/add/quotation", tokenCheck, checkPermission("quotation", "create"), AdminController.addQuotation);
//>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

router.post(
    "/addSubCategory",
    tokenCheck,
    AdminController.addSubCategory
);
router.patch(
    "/updateSubCategory/:id",
    tokenCheck,
    AdminController.updateSubCategory
);
router.get("/getsubcategory/:id",tokenCheck,AdminController.getSubCategory)
// Admin / owner only, own inventory, refused while the item is in use.
router.delete("/deletesubcategory/:id", tokenCheck, AdminController.deleteSubCategory);
// FIX: quotation PDF routes require quotation permissions.
router.get("/getquotationpdflist",      tokenCheck, checkPermission("quotation", "view"),   AdminController.getQuotationPdfList)
router.get("/downloadquotationpdf/:id", tokenCheck, checkPermission("quotation", "view"),   AdminController.downloadQuotationPdf);
router.post("/addquotationpdf",         tokenCheck, checkPermission("quotation", "create"), AdminController.addQuotationPdf)
router.get("/fuel-expense", tokenCheck, AdminController.getMeetingDistance);
router.get("/get-fuel-expense",tokenCheck,AdminController.getFuelExpense)
//>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
// Company routes (addcompany/getcompany/getcompany/:id/updatecompany/:id/
// assign-company-manager/:id/remove-company-manager/company-managers/:id/
// my-companies/switch-company/deletecompany/:id/add-bank/getowncompany) now
// live in src/modules/company/, mounted in server.ts — same URL paths.
//>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
// Branch/Shift/Department CRUD now live in src/modules/{branch,shift,
// department}/ — see each module's *.routes.ts, mounted in server.ts.
// Same URL paths as before. "assign-employee-shift" stays here — it's a
// cross-domain employee-assignment concern, not pure Shift/Department CRUD.
router.patch("/assign-employee-shift", tokenCheck, authorizeRoles(...ADMIN_AND_MANAGER), AdminController.assignEmployeeShift);
//>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
// Holiday routes (add/get/get-by-id/update) now live in
// src/modules/holiday/holiday.routes.ts, mounted in server.ts — same URL
// paths, extracted out of this file as the first slice of the modular
// backend architecture (see src/modules/README or the architecture plan).
// FIX: quotation CRUD routes require quotation permissions.
router.post("/addquotation",       tokenCheck, checkPermission("quotation", "create"), AdminController.addQuotation2)
// Sale order form: who an admin / owner / manager may create the order for (salesPersonId).
router.get("/salesorder/sales-people", tokenCheck, checkPermission("quotation", "create"), AdminController.getSalesPeopleForOrder)
router.get("/getquotationlist",    tokenCheck, checkPermission("quotation", "view"),   AdminController.getQuotationPdfList2)
router.post('/updatequotation/:id',tokenCheck, checkPermission("quotation", "update"), AdminController.updateQuotation)
//>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
// router.get("/get-bank",tokenCheck,AdminController.getBank);
// router.get("/get-bank/:id",tokenCheck,AdminController.getBankById);
// router.patch("/update-bank/:id",tokenCheck,AdminController.updateBank);
// router.delete("/delete-bank/:id",tokenCheck,AdminController.deleteBank);



router.get("/get-client",tokenCheck,AdminController.getClient);
// Own clients (MeetingUser.userId = caller): manager, and employee on the web
// "My Clients" page (same list the app shows at GET /api/my-clients).
router.get("/my-clients", tokenCheck, authorizeRoles("manager", "employee"), AdminController.getMyClients);
router.get("/get-client-details/:id", tokenCheck, AdminController.getClientDetails);
router.get("/client-details/:id", tokenCheck, AdminController.getClientDetails);
router.post("/update-client/:id",tokenCheck,AdminController.updateClient);
router.post("/category/:id",tokenCheck,AdminController.CategoryStatus);
router.post("/sub-category/:id",tokenCheck,AdminController.SubCategoryStatus);


// FIX: invoice routes now require explicit permissions.
// Draft invoices require proformainvoice:create; all other statuses require invoice:create (unchanged).
// getinvoice passes with EITHER invoice:view or proformainvoice:view (checkInvoiceViewPermission) —
// a user with only proformainvoice:view can still hit the route to see their drafts; the controller
// further filters which rows (draft vs non-draft) are actually returned. updateinvoice checks the
// invoice's CURRENT status — draft rows require proformainvoice:update, others require invoice:update.
router.post("/addinvoice",         tokenCheck, checkInvoiceCreatePermission(), AdminController.addInvoice);
router.get("/getinvoice",          tokenCheck, checkInvoiceViewPermission(),   AdminController.getInvoice);
router.post("/updateinvoice/:id",  tokenCheck, checkInvoiceUpdatePermission(), AdminController.updateInvoice);
router.post("/finalizeinvoice/:id", tokenCheck, checkInvoiceUpdatePermission(), AdminController.finalizeInvoice);
router.get("/get-record-sale",tokenCheck,AdminController.getRecordSale);
// FIX: report routes now require explicit permissions.
//      Generating/updating a report requires report:export; reading requires report:view.
router.post("/add-report",        tokenCheck, checkPermission("report", "export"), AdminController.addReport);
router.get("/get-report",         tokenCheck, checkPermission("report", "view"),   AdminController.getReport);
router.get("/get-report-details", tokenCheck, checkPermission("report", "view"),   AdminController.getReportDetails);
router.post("/update-report",     tokenCheck, checkPermission("report", "export"), AdminController.updateReport);
// router.delete("/delete-report/:id",tokenCheck,AdminController.deleteReport);


router.patch("/assign-admin/:id", tokenCheck, authorizeRoles(...ADMIN_ONLY), AdminController.assignAdmin);

router.get("/getalluser",tokenCheck,AdminController.GetAllUser)

// >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
router.get('/getusermeeting',tokenCheck,AdminController.getMeeting)
router.get('/getmeetingdetails/:id',tokenCheck,AdminController.getMeetingDetails)
router.get("/dashboard-summary", tokenCheck, authorizeRoles(...ADMIN_AND_MANAGER), AdminController.getDashboardSummary);
router.get("/top-performers", tokenCheck, authorizeRoles(...ADMIN_AND_MANAGER), AdminController.getTopPerformers);
router.get("/monthly-revenue", tokenCheck, authorizeRoles(...ADMIN_AND_MANAGER), AdminController.getMonthlyRevenue);
// Admin dashboard money cards (admin role only).
router.get("/admin-sales-summary", tokenCheck, authorizeRoles("admin"), AdminController.getAdminSalesSummary);
router.get("/client-type-breakdown", tokenCheck, authorizeRoles(...ADMIN_AND_MANAGER), AdminController.getClientTypeBreakdown);

// ── Notifications (admin-surface) ───────────────────────────────────────
// Same controller as /api/notifications (user.ts) — that surface's
// tokenCheck (jwtVerify2) only allows user/manager/employee, so admin
// and super_admin accounts 401 on every call there. The web admin panel's
// notification bell needs this to work for those two roles too.
router.get("/notifications",                 tokenCheck, NotificationController.getNotifications);
router.get("/notifications/unread-count",    tokenCheck, NotificationController.getUnreadCount);
router.patch("/notifications/read-all",      tokenCheck, NotificationController.markAllAsRead);
router.patch("/notifications/:id/read",      tokenCheck, NotificationController.markAsRead);
router.delete("/notifications/clear-all",    tokenCheck, NotificationController.clearAllNotifications);
router.delete("/notifications/:id",          tokenCheck, NotificationController.deleteNotification);
 









export default router;

