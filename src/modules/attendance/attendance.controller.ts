import { Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { createSuccess, badRequest } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import * as Middleware from "../../app/middlewear/comman";
import { Attendance, User } from "../../config/dbConnection";
import { canMarkAttendanceFrom, attendanceBlockedMessage, ATTENDANCE_CHANNEL_BLOCKED } from "../shared/attendanceAccess";
import * as AttendanceService from "./attendance.service";
import { getISTDateString } from "../shared/dateUtils";

// ============================================================
// Attendance controller — thin HTTP layer, extracted verbatim from
// admin.ts's getAttendance/markAttendancePresent/bulkMarkAttendance/
// userAttendance/AttendanceBook and user.ts's AttendancePunchIn/
// AttendancePunchOut/getTodayAttendance/AttendanceList.
// ============================================================

// ---- Admin/team-scoped ----

export const getAttendance = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const result = await AttendanceService.getAttendance(Number(userData.userId), callerCompanyId, req.query);
    res.status(200).json({
      success: true,
      message: "Attendance fetched successfully",
      data: result.data,
      pagination: result.pagination,
    });
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const markAttendancePresent = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const callerCompanyId = userData.companyId ? Number(userData.companyId) : null;
    const record = await AttendanceService.markAttendancePresent(Number(userData.userId), callerCompanyId, req.body);
    createSuccess(res, "Attendance updated", record);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const userAttendance = async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId } = req.query;
    if (!userId) {
      badRequest(res, "UserId is required", 400);
      return;
    }
    const userData = req.userData as JwtPayload;
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const result = await AttendanceService.userAttendance(Number(userData.userId), callerCompanyId, userId as string, req.query);
    createSuccess(res, "User attendance fetched successfully", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const attendanceSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const result = await AttendanceService.attendanceSummary(Number(userData.userId), callerCompanyId);
    res.status(200).json({
      success: true,
      message: "Attendance summary fetched successfully",
      data: result,
    });
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const AttendanceBook = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const result = await AttendanceService.attendanceBook(Number(userData.userId), callerCompanyId, req.query);
    res.status(200).json({
      success: true,
      message: "Attendance loaded",
      data: result,
    });
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const exportAttendanceReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const { buffer, filename } = await AttendanceService.exportAttendanceReportExcel(
      Number(userData.userId),
      callerCompanyId,
      req.query
    );
    res.set({
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename=${filename}`,
    });
    res.send(buffer);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const exportAttendanceBook = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const { buffer, filename, rowCount } = await AttendanceService.exportAttendanceBookExcel(
      Number(userData.userId),
      callerCompanyId,
      req.query
    );
    res.set({
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Export-Row-Count": String(rowCount),
      "Access-Control-Expose-Headers": "Content-Disposition, X-Export-Row-Count",
    });
    res.send(buffer);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const bulkMarkAttendance = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const result = await AttendanceService.bulkMarkAttendance(
      Number(userData.userId),
      userData.companyId ? Number(userData.companyId) : undefined,
      req.file as any,
      req.body
    );
    createSuccess(res, result.applied === 0 ? "No valid attendance rows to apply" : "Bulk attendance applied successfully", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// ---- Self-service (punch in/out, today, list) ----

// "App only" attendance (users.attendanceAccess = "mobile"): a punch sent
// from a web session is refused. Login and everything else still work.
const refuseWebPunchIfAppOnly = async (req: Request, res: Response): Promise<boolean> => {
  const userData = req.userData as any;
  if (userData?.ch !== "web") return false;
  const row: any = await User.findByPk(Number(userData?.userId), { attributes: ["id", "attendanceAccess"] });
  if (canMarkAttendanceFrom(row?.attendanceAccess, "web")) return false;
  res.status(403).json({
    success: false,
    code: 403,
    message: attendanceBlockedMessage,
    data: { code: ATTENDANCE_CHANNEL_BLOCKED, attendanceAccess: row?.attendanceAccess },
  });
  return true;
};

export const AttendancePunchIn = async (req: Request, res: Response): Promise<void> => {
  try {
    if (await refuseWebPunchIfAppOnly(req, res)) return;
    const userData = req.userData as JwtPayload;
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    const record = await AttendanceService.attendancePunchIn(Number(userData?.userId), callerCompanyId, req.body, req.file as any);
    createSuccess(res, "Punch-in recorded successfully", record);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const AttendancePunchOut = async (req: Request, res: Response): Promise<void> => {
  try {
    if (await refuseWebPunchIfAppOnly(req, res)) return;
    const userData = req.userData as JwtPayload;
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    const record = await AttendanceService.attendancePunchOut(Number(userData?.userId), callerCompanyId, req.body, req.files as any);
    createSuccess(res, "Punch-out recorded successfully", record);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const getTodayAttendance = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const record = await AttendanceService.getTodayAttendance(Number(userData?.userId));
    createSuccess(res, "Today attendance fetched successfully", record);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// Sale Person's own daily travel summary — attendance in/out, every
// meeting's leg, the closing leg, total distance and allowance for one date.
export const getMyTravelSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const date = (req.params.date as string) || getISTDateString();
    const companyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    const result = await AttendanceService.getMyTravelSummary(Number(userData?.userId), date, companyId);
    createSuccess(res, "Travel summary fetched successfully", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// GET /travel-range?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
export const getMyTravelSummaryRange = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };
    if (!startDate || !endDate) {
      badRequest(res, "startDate and endDate are required (YYYY-MM-DD)");
      return;
    }
    const companyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    const result = await AttendanceService.getMyTravelSummaryRange(Number(userData?.userId), startDate, endDate, companyId);
    createSuccess(res, "Travel summary fetched successfully", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

// ---- Admin/team-scoped travel view ----

export const getTeamTravelSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    const date = (req.params.date as string) || getISTDateString();
    const { page, limit, search } = req.query;
    const result = await AttendanceService.getTeamTravelSummary(Number(userData?.userId), callerCompanyId, date, { page: page ? Number(page) : undefined, limit: limit ? Number(limit) : undefined, search: search as string });
    createSuccess(res, "Team travel summary fetched successfully", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const getSalesPersonTravel = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const callerCompanyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
    const targetUserId = Number(req.params.userId);
    if (Number.isNaN(targetUserId)) {
      badRequest(res, "Invalid userId");
      return;
    }
    const date = (req.params.date as string) || getISTDateString();
    const result = await AttendanceService.getSalesPersonTravelForAdmin(
      Number(userData?.userId),
      callerCompanyId,
      targetUserId,
      date
    );
    createSuccess(res, "Travel summary fetched successfully", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const AttendanceList = async (req: Request, res: Response): Promise<void> => {
  try {
    const userData = req.userData as JwtPayload;
    const finalUserId = userData?.userId;
    const callerCompanyId = userData?.companyId ? Number(userData.companyId) : null;
    const data = req.query;

    // Company holidays for the same month are returned alongside the rows —
    // the app renders this list as a month calendar and a holiday has no
    // Attendance row of its own, so without them a holiday is indistinguishable
    // from a blank/absent day.
    const [{ data: attendanceRows, pagination }, holidays] = await Promise.all([
      Middleware.withuserlogin(Attendance, finalUserId, data),
      AttendanceService.getHolidaysForAttendanceMonth(Number(finalUserId), callerCompanyId, data),
    ]);
    res.status(200).json({
      success: true,
      message: "Attendance list fetched successfully",
      data: attendanceRows,
      holidays,
      pagination,
    });
  } catch (error) {
    handleServiceError(res, error);
  }
};

// ── Field Operations ──────────────────────────────────────────────────────
const callerOf = (req: Request) => {
  const userData = req.userData as JwtPayload;
  return {
    id: Number(userData?.userId),
    companyId: (userData as any)?.companyId ? Number((userData as any).companyId) : null,
  };
};

export const getTeamTravelLog = async (req: Request, res: Response): Promise<void> => {
  try {
    const caller = callerOf(req);
    const today = getISTDateString();
    const from = String(req.query.from || today);
    const to = String(req.query.to || from);
    const userId = req.query.userId ? Number(req.query.userId) : undefined;
    const result = await AttendanceService.getTeamTravelLog(caller.id, caller.companyId, from, to, {
      search: req.query.search ? String(req.query.search) : undefined,
      userId: Number.isFinite(userId) ? userId : undefined,
    });
    createSuccess(res, "Travel log fetched successfully", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const recalculateTeamTravel = async (req: Request, res: Response): Promise<void> => {
  try {
    const caller = callerOf(req);
    const result = await AttendanceService.recalculateTeamTravel(caller.id, caller.companyId, req.body || {});
    createSuccess(res, "Travel recalculated", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const decideHeldTravelAllowance = async (req: Request, res: Response): Promise<void> => {
  try {
    const caller = callerOf(req);
    const targetUserId = Number(req.params.userId);
    if (!Number.isFinite(targetUserId)) {
      badRequest(res, "Invalid userId");
      return;
    }
    const result = await AttendanceService.decideHeldTravelAllowance(
      caller.id, caller.companyId, targetUserId, String(req.params.date), req.body || {}
    );
    createSuccess(res, result.status === "partial_approved" ? "Allowance approved" : "Allowance rejected", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};

export const getFieldOpsOverview = async (req: Request, res: Response): Promise<void> => {
  try {
    const caller = callerOf(req);
    const days = req.query.days ? Number(req.query.days) : 30;
    const result = await AttendanceService.getFieldOpsOverview(caller.id, caller.companyId, Number.isFinite(days) ? days : 30);
    createSuccess(res, "Field operations overview fetched successfully", result);
  } catch (error) {
    handleServiceError(res, error);
  }
};
