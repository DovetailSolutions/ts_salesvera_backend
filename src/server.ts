import { applySecurity } from "./config/security";
import dotenv from "dotenv";
dotenv.config();

// Validate required env vars before anything else loads (fails fast instead
// of silently falling back to insecure defaults).
import { FRONTEND_URL } from "./config/env";

import express, { Request, Response } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import path from "path";
import http from "http";

import { connectDB, sequelize } from "./config/dbConnection";
import { ensureLeaveTypeSchema, ensureEmployeeCode, ensureNotificationPreferences, ensureChatRoomOwnership, ensureBranchVisibilityToggle, ensureCompanyBrandingColumns, ensureTallyMastersSchema, ensureEmployeeExtraDetailsSchema, ensureEmployeeBankAccountsSchema, ensureDocumentsSchema } from "./config/schemaExtensions";
import adminRouter from "./app/router/admin";
import UserRouter from "./app/router/user";
import permissionRouter from "./app/router/permission";
import taskRouter from "./app/router/task";
import taskReassignRoutes from "./modules/task/taskReassign.routes";
import bulkSyncRouter from "./app/router/bulkSync";
import holidayRoutes from "./modules/holiday/holiday.routes";
import branchRoutes from "./modules/branch/branch.routes";
import shiftRoutes from "./modules/shift/shift.routes";
import allocationRoutes from "./modules/allocation/allocation.routes";
import departmentRoutes from "./modules/department/department.routes";
import leaveRoutes from "./modules/leave/leave.routes";
import accessExtensionRoutes from "./modules/accessExtension/accessExtension.routes";
import attendanceRoutes from "./modules/attendance/attendance.routes";
import attendancePolicyRoutes from "./modules/attendancePolicy/attendancePolicy.routes";
import attendanceSelfRoutes from "./modules/attendance/attendanceSelf.routes";
import geoFencingRoutes from "./modules/geoFencing/geoFencing.routes";
import attendanceSecurityRoutes from "./modules/attendanceSecurity/attendanceSecurity.routes";
import attendanceRegularizationRoutes from "./modules/attendanceRegularization/attendanceRegularization.routes";
import attendanceRegularizationSelfRoutes from "./modules/attendanceRegularization/attendanceRegularizationSelf.routes";
import companyRoutes from "./modules/company/company.routes";
import authRoutes from "./modules/auth/auth.routes";
import preferencesRoutes from "./modules/preferences/preferences.routes";
import reportsRoutes from "./modules/reports/reports.routes";
import meetingRoutes from "./modules/meeting/meeting.routes";
import meetingSummaryRoutes from "./modules/meeting/meetingSummary.routes";
import { contactPublicRoutes, contactAdminRoutes } from "./modules/contact/contact.routes";
import superAdminRoutes from "./modules/superAdmin/superAdmin.routes";
import planAccessRoutes from "./modules/subscription/planAccess.routes";
import setupTrackingRoutes from "./modules/setupTracking/setupTracking.routes";
import announcementRoutes from "./modules/announcement/announcement.routes";
import managerCapabilitiesRoutes from "./modules/managerCapabilities/managerCapabilities.routes";
import managerDashboardRoutes from "./modules/managerDashboard/managerDashboard.routes";
import employeeProfileRoutes from "./modules/employeeProfile/employeeProfile.routes";
import locationRoutes from "./modules/location/location.routes";
import saleOrderCancelRoutes from "./modules/saleOrder/saleOrderCancel.routes";
import userStatusRoutes from "./modules/userStatus/userStatus.routes";
import passwordOtpRoutes from "./modules/passwordOtp/passwordOtp.routes";
import employeePhotoRoutes from "./modules/employeePhoto/employeePhoto.routes";
import leaveBulkRoutes from "./modules/leave/leaveBulk.routes";
import reportingRoutes from "./modules/reporting/reporting.routes";
import employee360Routes from "./modules/employee360/employee360.routes";
import teamCalendarRoutes from "./modules/teamCalendar/teamCalendar.routes";
import clientBulkRoutes from "./modules/client/clientBulk.routes";
import saleOrderScanRoutes from "./modules/saleOrder/saleOrderScan.routes";
import assetRoutes from "./modules/asset/asset.routes";
import clientRoutes from "./modules/client/client.routes";
import inventoryRoutes from "./modules/inventory/inventory.routes";
import birthdayRoutes from "./modules/birthday/birthday.routes";
import compOffRoutes from "./modules/compOff/compOff.routes";
import compOffSelfRoutes from "./modules/compOff/compOffSelf.routes";
import separationRoutes from "./modules/separation/separation.routes";
import salesReportRoutes from "./modules/salesReport/salesReport.routes";
import mySalesRoutes from "./modules/mySales/mySales.routes";
import taskDashboardRoutes from "./modules/taskDashboard/taskDashboard.routes";
import leadRoutes from "./modules/lead/lead.routes";
import { digitalCardApiRoutes, digitalCardPublicRoutes } from "./modules/digitalCard/digitalCard.routes";
import salesTargetRoutes from "./modules/salesTarget/salesTarget.routes";
import documentRoutes from "./modules/document/document.routes";
import swaggerUi from "swagger-ui-express";
import { initChatSocket } from "./Notigication/chat";
import { initTaskSocket } from "./Notigication/task";
import { initAnnouncementSocket } from "./Notigication/announcement";
import { registerIo } from "./config/notificationService";
import { startCronJobs } from "./config/cronJobs";
import { startAnnouncementCronJobs } from "./config/announcementCron";
import { Server } from "socket.io";

const swaggerFile = require(path.join(__dirname, "../swagger-output.json"));
const app = express();
const PORT = process.env.PORT || 5000;

// FIX: was `origin: true` (reflects and allows ANY request origin) — fine
// with credentials:true as long as the only credential in play was a
// Bearer token a page has to deliberately attach in JS, but now that
// /admin/login sets a real browser-managed cookie, ANY origin being
// allowed to make credentialed requests means any site could trigger
// authenticated requests carrying it. Restricted to an explicit allowlist
// (FRONTEND_URL, comma-separated for more than one legitimate origin —
// e.g. a staging environment) instead. Requests with no Origin header at
// all (curl, Postman, server-to-server, the mobile app) are still allowed
// through — CORS only ever governs browser-enforced cross-origin reads,
// it was never what protected non-browser callers.
// Every origin is allowed. Set FRONTEND_URL (comma-separated) to go back to
// an allowlist — see CORS_ALLOW_ALL below.
const allowedOrigins = FRONTEND_URL.split(",").map((o) => o.trim()).filter(Boolean);
const CORS_ALLOW_ALL = process.env.CORS_ALLOW_ALL !== "false";
app.use(
  cors({
    origin: (origin, callback) => {
      if (CORS_ALLOW_ALL || !origin || allowedOrigins.includes(origin)) return callback(null, true);
      console.warn(`CORS: rejected request from unlisted origin "${origin}" — add it to FRONTEND_URL if legitimate.`);
      return callback(null, false);
    },
    credentials: true,
  })
);
app.use(cookieParser());
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Security headers + rate limits (config/security.ts). After the body
// parsers (login / OTP limits key on the e-mail), before every route.
applySecurity(app);

// ✅ Global JSON syntax error handler
app.use((err: any, req: Request, res: Response, next: any) => {
  if (err instanceof SyntaxError && "body" in err) {
    return res.status(400).json({
      success: false,
      message: "Invalid JSON format in request body",
    });
  }
  next();
});

app.use("/uploads", express.static(path.join(__dirname, "../uploads")));

app.use("/admin", adminRouter);
app.use("/api", UserRouter);
app.use("/admin/permissions", permissionRouter);
// Task reassignment (all roles) — before taskRouter, whose "/:id" would match these paths.
app.use("/admin/task", taskReassignRoutes);
app.use("/api/task", taskReassignRoutes);
app.use("/admin/task", taskRouter);
app.use("/admin/bulk", bulkSyncRouter);
// Modular backend architecture — extracted domains mount here, same URL
// paths as their old admin.ts equivalents. See src/modules/.
app.use("/admin", holidayRoutes);
app.use("/admin", branchRoutes);
app.use("/admin", shiftRoutes);
app.use("/admin", allocationRoutes);
app.use("/admin", departmentRoutes);
app.use("/admin", leaveRoutes);
app.use("/admin", attendanceRoutes);
app.use("/admin", attendancePolicyRoutes);
app.use("/api", attendanceSelfRoutes);
app.use("/api", attendanceRegularizationSelfRoutes);
app.use("/admin", geoFencingRoutes);
app.use("/admin", attendanceSecurityRoutes);
app.use("/admin", attendanceRegularizationRoutes);
app.use("/admin", companyRoutes);
app.use("/admin", authRoutes);
app.use("/admin", preferencesRoutes);
app.use("/admin", reportsRoutes);
app.use("/admin", meetingRoutes);
// AI Meeting Summary — web (/admin) and the mobile app (/api).
app.use("/admin", meetingSummaryRoutes);
app.use("/api", meetingSummaryRoutes);
app.use("/admin", announcementRoutes);
app.use("/admin", managerCapabilitiesRoutes);
app.use("/admin", managerDashboardRoutes);
app.use("/admin", employeeProfileRoutes);
app.use("/admin", locationRoutes);
app.use("/admin", saleOrderCancelRoutes);
app.use("/admin", userStatusRoutes);
app.use("/admin", passwordOtpRoutes);
// Same routes for the mobile app (admin token from /api/login).
app.use("/api", passwordOtpRoutes);
// Employee photo set by the owner / an admin (web and mobile).
app.use("/admin", employeePhotoRoutes);
app.use("/api", employeePhotoRoutes);
app.use("/admin", leaveBulkRoutes);
app.use("/admin", reportingRoutes);
app.use("/admin", employee360Routes);
app.use("/admin", teamCalendarRoutes);
app.use("/admin", clientBulkRoutes);
app.use("/api", clientBulkRoutes);
app.use("/api", saleOrderCancelRoutes);
app.use("/admin", saleOrderScanRoutes);
app.use("/api", saleOrderScanRoutes);
app.use("/admin", assetRoutes);
app.use("/admin", clientRoutes);
app.use("/admin", inventoryRoutes);
app.use("/admin", birthdayRoutes);
app.use("/admin", compOffRoutes);
app.use("/api", compOffSelfRoutes);
app.use("/admin", separationRoutes);
app.use("/admin", salesReportRoutes);
app.use("/api", mySalesRoutes);
app.use("/admin", taskDashboardRoutes);
app.use("/api", taskDashboardRoutes);
// Leads (Basic CRM) — same routes for the web (/admin) and the mobile app (/api).
app.use("/admin", leadRoutes);
app.use("/api", leadRoutes);
// Digital business card: the app's own card, and the public page its QR opens.
app.use("/api", digitalCardApiRoutes);
app.use("/card", digitalCardPublicRoutes);
app.use("/admin", salesTargetRoutes);
app.use("/api", salesTargetRoutes);
// Document Collection (brochures & company documents) — web (/admin) and app (/api).
app.use("/admin", documentRoutes);
app.use("/api", documentRoutes);
app.use("/api", contactPublicRoutes);
app.use("/admin", contactAdminRoutes);
// setupTrackingRoutes and accessExtensionRoutes are mounted BEFORE
// superAdminRoutes on purpose — see the FIX note in superAdmin.routes.ts: a
// path-less router.use(tokenCheck) there previously shadowed any route
// mounted after it, and superAdmin.routes.ts's own "/super-admin"-scoped
// tokenCheck/authorizeRoles would otherwise still redundantly re-run ahead
// of accessExtensionRoutes' own identical gate on its "/super-admin/..."
// routes (harmless either order, but this avoids running it twice).
app.use("/admin", setupTrackingRoutes);
app.use("/admin", accessExtensionRoutes);
app.use("/admin", planAccessRoutes);
app.use("/admin", superAdminRoutes);

app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerFile, {
  swaggerOptions: {
    requestInterceptor: (req: any) => {
      req.headers["ngrok-skip-browser-warning"] = "true";
      return req;
    }
  }
}));

app.get("/", (req: Request, res: Response) => {
  res.send("Hello from TypeScript Express!");
});

// Create HTTP server (IMPORTANT)
const server = http.createServer(app);

// Initialize socket.io
const io = new Server(server, {
  // Chat files and voice notes arrive as base64 inside one socket event
  // (sendFileMessage). The 1 MB default silently dropped — and disconnected
  // on — anything over ~750 KB of real file. 16 MB covers 5-minute voice
  // notes and normal photos/documents.
  maxHttpBufferSize: 16 * 1024 * 1024,
  cors: {
    origin: true, // reflect request origin — required when credentials: true (can't combine with "*")
    credentials: true,
  },
});

initChatSocket(io);
initTaskSocket(io);
initAnnouncementSocket(io);

// Register io so notificationService can deliver real-time events
registerIo(io);

// Start server (IMPORTANT)
server.listen(PORT, async () => {
  await connectDB();
  await ensureLeaveTypeSchema(sequelize);
  await ensureEmployeeCode(sequelize);
  await ensureNotificationPreferences(sequelize);
  await ensureChatRoomOwnership(sequelize);
  await ensureBranchVisibilityToggle(sequelize);
  await ensureCompanyBrandingColumns(sequelize);
  await ensureTallyMastersSchema(sequelize);
  await ensureEmployeeExtraDetailsSchema(sequelize);
  await ensureEmployeeBankAccountsSchema(sequelize);
  await ensureDocumentsSchema(sequelize);
  startCronJobs(); // ⏰ Start scheduled cron jobs (auto punch-out at 11:59 PM IST)
  startAnnouncementCronJobs(); // ⏰ Publish scheduled announcements once due
  console.log(`Server is running on http://localhost:${PORT}`);
});
