import { Router } from "express";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission } from "../../config/checkPermission";
import getUploadMiddleware from "../../config/fileUploads";
import * as AttendanceController from "./attendance.controller";
import { authorizeRoles, ADMIN_ONLY } from "../../app/middlewear/rbac";
import { handleAttendancePhoto } from "./attendancePhotoUpload";

// ============================================================
// Attendance routes (admin/team-scoped side) — mounted directly on the
// /admin router in server.ts, same URL paths and same checkPermission gates
// as before. This module fully replaces the attendance functions that used
// to live in admin.ts/router/admin.ts.
// ============================================================
const router = Router();
const attendanceBulk = getUploadMiddleware("attendance-bulk");

router.get("/get-attendance", tokenCheck, checkPermission("attendance", "view"), AttendanceController.getAttendance);
router.post("/mark-attendance-present", tokenCheck, checkPermission("attendance", "update"), AttendanceController.markAttendancePresent);
// Bulk attendance upload (xlsx: one row per employee, one column per date).
// Matches rows by numeric Employee ID against the admin/manager's own team,
// and stamps Attendance.status directly per the mapping in bulkMarkAttendance.
router.post(
  "/bulk-mark-attendance",
  tokenCheck,
  checkPermission("attendance", "update"),
  attendanceBulk.single("file"),
  AttendanceController.bulkMarkAttendance
);
router.get("/user-attendance", tokenCheck, checkPermission("attendance", "view"), AttendanceController.userAttendance);
router.get("/attendance-book", tokenCheck, checkPermission("attendance", "view"), AttendanceController.AttendanceBook);
// Excel export of the full Attendance Register (all pages, not just the one
// on screen). Query: year, month, search, role ("all" | "Employee" | "Manager"),
// userId (optional — one team member's file).
router.get("/attendance-book/export", tokenCheck, checkPermission("attendance", "view"), AttendanceController.exportAttendanceBook);
// Admin/manager team attendance summary: total child count, present today,
// absent today, on leave today — all derived from batched COUNT queries
// (no row fetching) so it responds fast regardless of team size.
router.get("/attendance-summary", tokenCheck, checkPermission("attendance", "view"), AttendanceController.attendanceSummary);
// Excel export of the admin/manager's own team's attendance (childIds only).
// Query: startDate/endDate (default: current month), userId (optional — one
// team member instead of the whole team).
router.get(
  "/attendance-report/export",
  tokenCheck,
  checkPermission("attendance", "view"),
  AttendanceController.exportAttendanceReport
);

// Admin/manager view of one Sale Person's daily travel (their own
// company-scoped team only — see getSalesPersonTravelForAdmin).
router.get(
  "/sales-person/:userId/travel/:date",
  tokenCheck,
  checkPermission("attendance", "view"),
  AttendanceController.getSalesPersonTravel
);

// "My Team" travel overview — one row per direct-report employee for the
// date, so a manager/admin can scan everyone before drilling into one.
router.get(
  "/sales-team/travel-summary/:date",
  tokenCheck,
  checkPermission("attendance", "view"),
  AttendanceController.getTeamTravelSummary
);

// Field Operations → Daily Mileage Logs (range), read: admin + manager (team).
router.get("/sales-team/travel-log", tokenCheck, checkPermission("attendance", "view"), AttendanceController.getTeamTravelLog);
// Field Operations → Overview counts.
router.get("/field-ops/overview", tokenCheck, checkPermission("attendance", "view"), AttendanceController.getFieldOpsOverview);
// Recalculate never-calculated / failed days from saved locations, and
// approve or reject an allowance held on a "partial" day. Admin / owner only;
// team scope is checked in the service and every change is audit-logged.
router.post("/sales-team/travel/recalculate", tokenCheck, authorizeRoles(...ADMIN_ONLY), AttendanceController.recalculateTeamTravel);
router.post(
  "/sales-person/:userId/travel/:date/allowance",
  tokenCheck,
  authorizeRoles(...ADMIN_ONLY),
  AttendanceController.decideHeldTravelAllowance
);


// Self-service punch in/out and travel summary for web admin / portal users
router.post(
  "/attendance/punch-in",
  tokenCheck,
  checkPermission("attendance", "create"),
  handleAttendancePhoto,
  AttendanceController.AttendancePunchIn
);
router.post("/attendance/punch-out", tokenCheck, checkPermission("attendance", "update"), AttendanceController.AttendancePunchOut);
router.get("/attendance/today", tokenCheck, checkPermission("attendance", "view"), AttendanceController.getTodayAttendance);
router.get("/travel-range", tokenCheck, checkPermission("attendance", "view"), AttendanceController.getMyTravelSummaryRange);
router.get("/travel/today", tokenCheck, checkPermission("attendance", "view"), AttendanceController.getMyTravelSummary);
router.get("/travel/:date", tokenCheck, checkPermission("attendance", "view"), AttendanceController.getMyTravelSummary);

export default router;

