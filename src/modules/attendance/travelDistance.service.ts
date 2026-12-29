import { Op } from "sequelize";
import { Attendance, AttendanceAuditLog, Meeting, MeetingUser, MeetingCompany, SalesPersonTravelLog, User } from "../../config/dbConnection";
import { calculateDrivingDistance, isValidCoordinate, DrivingDistanceResult } from "../../services/googleRoutes.service";
import { findEffectiveVehicleAllowanceRateForDate } from "../company/company.service";
import { ServiceError } from "../shared/serviceError";

export { isValidCoordinate, calculateDrivingDistance, DrivingDistanceResult };

export const parseDistanceStringToKm = (value: string | null | undefined): number => {
  if (!value) return 0;
  const match = String(value).trim().match(/^([\d.]+)\s*(km|m)$/i);
  if (!match) return 0;
  const num = Number(match[1]);
  if (Number.isNaN(num)) return 0;
  return match[2].toLowerCase() === "m" ? num / 1000 : num;
};

// A road leg can't physically be driven faster than ordinary highway speeds
// allow. Above this average implied speed, the problem is the GPS fix (e.g.
// a network/IP-based fallback location miles from the real spot), not the
// Google Maps distance — so it must not be trusted as a paid distance any
// more than a failed API call would be.
export const MAX_PLAUSIBLE_ROAD_SPEED_KMH = 120;

export const isPlausibleLeg = (distanceKm: number, elapsedMs: number): boolean => {
  if (!(distanceKm > 0)) return true;
  if (elapsedMs <= 0) return false;
  const elapsedHours = elapsedMs / 3_600_000;
  return distanceKm / elapsedHours <= MAX_PLAUSIBLE_ROAD_SPEED_KMH;
};

// Record an explicit travel segment in sales_person_travel_logs
export const recordTravelSegment = async (params: {
  userId: number;
  companyId: number;
  attendanceId?: number | null;
  fromType: "ATTENDANCE_IN" | "MEETING_OUT" | "MEETING";
  fromId?: number | null;
  fromLatitude: string;
  fromLongitude: string;
  fromTimestamp?: Date | null;
  toType: "MEETING_IN" | "MEETING" | "ATTENDANCE_OUT";
  toId?: number | null;
  toLatitude: string;
  toLongitude: string;
  toTimestamp?: Date | null;
}) => {
  const {
    userId,
    companyId,
    attendanceId = null,
    fromType,
    fromId = null,
    fromLatitude,
    fromLongitude,
    fromTimestamp = new Date(),
    toType,
    toId = null,
    toLatitude,
    toLongitude,
    toTimestamp = new Date(),
  } = params;

  if (!isValidCoordinate(fromLatitude, fromLongitude) || !isValidCoordinate(toLatitude, toLongitude)) {
    console.warn("recordTravelSegment: Invalid coordinates, skipping log creation");
    return null;
  }

  const result = await calculateDrivingDistance(fromLatitude, fromLongitude, toLatitude, toLongitude);
  let distanceMeters = 0;
  let distanceKm = 0;
  let travelDuration: string | null = null;

  if (result.success && result.distanceMeters !== undefined) {
    distanceMeters = result.distanceMeters;
    distanceKm = result.distanceKm || Number((distanceMeters / 1000).toFixed(3));
    travelDuration = result.duration || null;
  }

  const log = await SalesPersonTravelLog.create({
    userId,
    companyId,
    attendanceId,
    fromType,
    fromId,
    fromLatitude: String(fromLatitude),
    fromLongitude: String(fromLongitude),
    fromTimestamp: fromTimestamp ? new Date(fromTimestamp) : new Date(),
    toType,
    toId,
    toLatitude: String(toLatitude),
    toLongitude: String(toLongitude),
    toTimestamp: toTimestamp ? new Date(toTimestamp) : new Date(),
    distanceMeters,
    distanceKm,
    travelDuration,
  });

  return { log, result };
};

// ── Travel day status (attendance.distanceCalculationStatus, STRING(20)) ──
//   calculated        full journey measured; allowance locked
//   no_meetings       no completed meeting that day (0 km)
//   failed            a leg couldn't be measured (Google failure / bad GPS)
//   partial           forgotten punch-out or no punch-out location: the
//                     meeting legs are saved, the last leg is missing, and
//                     the allowance is HELD until an admin decides
//   partial_approved  admin approved the held allowance (km x locked rate)
//   partial_rejected  admin rejected it (allowance 0)
//   (null)            never calculated — shown as "not_calculated"
export const TRAVEL_STATUS = {
  CALCULATED: "calculated",
  NO_MEETINGS: "no_meetings",
  FAILED: "failed",
  PARTIAL: "partial",
  PARTIAL_APPROVED: "partial_approved",
  PARTIAL_REJECTED: "partial_rejected",
} as const;

// Statuses whose allowance is final and may be paid / claimed.
export const FINAL_ALLOWANCE_STATUSES = new Set<string>([
  TRAVEL_STATUS.CALCULATED,
  TRAVEL_STATUS.NO_MEETINGS,
  TRAVEL_STATUS.PARTIAL_APPROVED,
  TRAVEL_STATUS.PARTIAL_REJECTED,
]);

// Statuses a recalculation may overwrite (null = never calculated). A final
// status is never recalculated — its locked rate/allowance must not change.
export const RECALCULABLE_STATUSES = new Set<string>([TRAVEL_STATUS.FAILED]);

// A day closed without a punch-out: the missed punch-out job under a "mark
// absent" policy ends the session but leaves punch_out empty (so no system
// time is counted as work). For travel it is a closed day, not one in
// progress — only a running session keeps status "present".
export const isClosedWithoutPunchOut = (row: any): boolean =>
  !!row?.punch_in && !row?.punch_out && !!row?.status && !OPEN_SESSION_STATUSES.includes(row.status);

// Statuses of a session that is still running.
export const OPEN_SESSION_STATUSES = ["present", "in"];

// Closed either way (punched out, or closed without a punch-out).
export const isClosedDay = (row: any): boolean => !!row?.punch_in && (!!row?.punch_out || isClosedWithoutPunchOut(row));

// Daily travel summary (self-service and admin views share this)
// companyId: optional — the caller's company from their token. When given it
// is used for the rate lookup instead of the user's tenantId (see below).
export const getSalesPersonTravelSummary = async (userId: number, date: string, companyId?: number | null) => {
  const startOfDay = new Date(`${date}T00:00:00.000+05:30`);
  const endOfDay = new Date(`${date}T23:59:59.999+05:30`);

  const attendance = await Attendance.findOne({
    where: { employee_id: userId, date },
    attributes: [
      "id", "date", "status",
      "punch_in", "punch_out",
      "latitude_in", "longitude_in", "latitude_out", "longitude_out",
      "locationNameIn", "locationNameOut",
      "lastMeetingId", "finalLegDistanceKm", "totalTravelDistanceKm",
      "vehicleAllowanceRateApplied", "vehicleAllowance", "distanceCalculationStatus", "autoPunchedOut",
      // Read-only context for explaining a day whose times were corrected
      // after its travel was saved (the employee's Field Operations page).
      "attendanceSource", "originalPunchIn", "originalPunchOut",
    ],
    // A day can hold several punch sessions; the latest one's travel total
    // already covers the whole day (meeting legs + its closing leg).
    order: [["id", "DESC"]],
  });

  const meetings = await Meeting.findAll({
    where: {
      userId,
      [Op.or]: [
        { meetingTimeIn: { [Op.between]: [startOfDay, endOfDay] } },
        { scheduledTime: { [Op.between]: [startOfDay, endOfDay] } },
      ],
    },
    attributes: [
      "id", "status", "meetingPurpose", "scheduledTime",
      "meetingTimeIn", "meetingTimeOut",
      "latitude_in", "longitude_in", "latitude_out", "longitude_out",
      "legDistance", "totalDistance",
    ],
    // Meeting locations never need reverse geocoding — the real customer
    // name/address is already on file (spec's "Location Name Priority":
    // customer name beats a geocoded street address every time). Split
    // across two related records: MeetingUser (personName, contact info)
    // and MeetingCompany (the actual companyName + address/city/state —
    // NOT on MeetingUser despite the similarly-named column there, which
    // CreateMeeting never populates).
    include: [
      { model: MeetingUser, attributes: ["id", "name", "companyName"], required: false },
      { model: MeetingCompany, attributes: ["id", "companyName", "address", "city", "state"], required: false },
    ],
    order: [["meetingTimeIn", "ASC"], ["scheduledTime", "ASC"]],
  });

  // Fetch persisted travel segment logs
  const travelLogs = await SalesPersonTravelLog.findAll({
    where: {
      userId,
      createdAt: { [Op.between]: [startOfDay, endOfDay] },
    },
    order: [["id", "ASC"]],
  });

  // Build segments representation
  let segments: any[] = travelLogs.map((log: any) => ({
    id: log.id,
    fromType: log.fromType,
    fromId: log.fromId,
    fromLatitude: log.fromLatitude,
    fromLongitude: log.fromLongitude,
    fromTimestamp: log.fromTimestamp,
    toType: log.toType,
    toId: log.toId,
    toLatitude: log.toLatitude,
    toLongitude: log.toLongitude,
    toTimestamp: log.toTimestamp,
    distanceMeters: log.distanceMeters,
    distanceKm: log.distanceKm,
    travelDuration: log.travelDuration,
    distanceDisplay: `${log.distanceKm} km`,
  }));

  // Fallback / fallback format if no travel logs yet but meetings exist
  if (segments.length === 0 && meetings.length > 0) {
    segments = meetings.map((m: any, idx: number) => ({
      id: m.id,
      fromType: idx === 0 ? "ATTENDANCE_IN" : "MEETING_OUT",
      fromId: idx === 0 ? null : meetings[idx - 1].id,
      toType: "MEETING_IN",
      toId: m.id,
      distanceKm: parseDistanceStringToKm(m.legDistance),
      distanceDisplay: m.legDistance || null,
    }));
  }

  // Calculate total daily distance
  let totalDistanceKm: number = 0;
  if (segments.length > 0) {
    totalDistanceKm = Number(
      segments.reduce((acc: number, s: any) => acc + (Number(s.distanceKm) || 0), 0).toFixed(3)
    );
  } else if (attendance && attendance.totalTravelDistanceKm != null) {
    totalDistanceKm = attendance.totalTravelDistanceKm;
  }

  // Resolve the vehicle allowance rate for this day.
  //
  // FIX: this used to unconditionally overwrite vehicleAllowanceRateApplied
  // with today's live Company.vehicleAllowanceRatePerKm on every read of
  // this function — including for a day that had ALREADY been finalized at
  // punch-out with its own locked-in rate. Since this same function backs
  // every "view a day's travel" call (self-service, admin, Fuel Expenses),
  // simply reopening an old day after the company rate changed silently
  // replaced its historical rate/allowance with today's rate — exactly the
  // "old travel recalculated with the new rate" bug this must not do.
  //
  // A day that's already been finalized (vehicleAllowanceRateApplied set at
  // punch-out — see attendance.service.ts's applyTravelSummaryOnPunchOut)
  // ALWAYS keeps that stored rate. Only an unfinalized day (still in
  // progress today, or an old day that was never finalized) resolves a
  // rate — and even then, the rate effective ON THAT DAY (via the
  // effective-dated company_vehicle_allowance_rates history), never
  // whatever is effective today.
  let vehicleAllowanceRateApplied = attendance?.vehicleAllowanceRateApplied;
  if (vehicleAllowanceRateApplied == null) {
    // tenantId is the OWNER's user id, not a company id — looking that up
    // found no rate history and fell back to ₹10, ignoring the rate the
    // admin set (e.g. ₹0). Prefer the real company when the caller has it.
    let rateCompanyId = companyId ?? null;
    if (rateCompanyId == null) {
      const user = await User.findByPk(userId, { attributes: ["tenantId"] });
      rateCompanyId = (user as any)?.tenantId ?? null;
    }
    vehicleAllowanceRateApplied = rateCompanyId
      ? await findEffectiveVehicleAllowanceRateForDate(rateCompanyId, date, userId)
      : 10;
  }

  // Which state the day is in. Only a FINAL status carries a payable
  // allowance; everything else returns vehicleAllowance null so no screen
  // (or the Daily Travel expense claim, which reads this) can show or pay a
  // guessed amount. A day still in progress gets an estimate in its own
  // field, clearly separate from the payable one.
  const storedStatus: string | null = attendance?.distanceCalculationStatus ?? null;
  let dayStatus: string;
  if (storedStatus) dayStatus = storedStatus;
  else if (attendance && (attendance.punch_out || isClosedWithoutPunchOut(attendance))) dayStatus = "not_calculated";
  else if (attendance && attendance.punch_in) dayStatus = "in_progress";
  else dayStatus = segments.length > 0 ? "no_attendance" : "no_meetings";

  const allowanceIsFinal = FINAL_ALLOWANCE_STATUSES.has(dayStatus);
  const vehicleAllowance: number | null = allowanceIsFinal
    ? Number(attendance?.vehicleAllowance ?? 0)
    : null;
  const estimatedAllowance: number | null = dayStatus === "in_progress"
    ? Number((totalDistanceKm * vehicleAllowanceRateApplied).toFixed(2))
    : null;
  // A held (partial) day shows the amount waiting for approval.
  const heldAllowance: number | null = dayStatus === TRAVEL_STATUS.PARTIAL && attendance?.totalTravelDistanceKm != null
    ? Number((Number(attendance.totalTravelDistanceKm) * vehicleAllowanceRateApplied).toFixed(2))
    : null;
  // Distance: the stored day total once finalized; the live sum while in
  // progress; nothing for a day that was never (or couldn't be) measured.
  const reportedDistanceKm: number | null =
    dayStatus === "not_calculated" || dayStatus === TRAVEL_STATUS.FAILED
      ? null
      : attendance?.totalTravelDistanceKm != null && storedStatus
        ? Number(attendance.totalTravelDistanceKm)
        : totalDistanceKm;
  // Meetings started but never checked out — their next leg can't be measured.
  const openMeetings = meetings.filter((m: any) => m.meetingTimeIn && !m.meetingTimeOut).length;

  // ── Human-readable labels (spec items 38/40/57) ───────────────────────
  // Meeting: customer/company name first, "Industrial Area, Mohali"-style
  // address second — never geocoded, MeetingUser already has real data.
  // Attendance: the branch-match/geocoded name persisted at punch time,
  // falling back to "Location unavailable" rather than raw coordinates.
  const meetingLabel = (m: any) => {
    const mu = m?.MeetingUser;
    const mc = m?.MeetingCompany;
    return {
      name: mc?.companyName || mu?.companyName || mu?.name || "Meeting",
      subtitle: [mc?.address, mc?.city, mc?.state].filter(Boolean).join(", ") || null,
    };
  };
  const attendanceLabel = (name: string | null | undefined) => ({
    name: name || "Location unavailable",
    subtitle: null,
  });

  const meetingsPlain = meetings.map((m: any) => {
    const plain = m.get({ plain: true });
    plain.location = meetingLabel(m);
    return plain;
  });

  const attendancePlain: any = attendance ? attendance.get({ plain: true }) : null;
  if (attendancePlain) {
    attendancePlain.locationIn = attendanceLabel(attendancePlain.locationNameIn);
    attendancePlain.locationOut = attendanceLabel(attendancePlain.locationNameOut);
  }

  const meetingById = new Map(meetingsPlain.map((m: any) => [m.id, m]));
  const describePoint = (type: string | null, id: number | null) => {
    if (type === "ATTENDANCE_IN") return attendancePlain?.locationIn ?? attendanceLabel(null);
    if (type === "ATTENDANCE_OUT") return attendancePlain?.locationOut ?? attendanceLabel(null);
    if (id != null && meetingById.has(id)) return (meetingById.get(id) as any).location;
    return { name: "Location unavailable", subtitle: null };
  };

  const segmentsWithLabels = segments.map((s: any) => ({
    ...s,
    from: describePoint(s.fromType, s.fromId),
    to: describePoint(s.toType, s.toId),
  }));

  // Read-only: the decision on a held day (approved / rejected, when, by
  // whom, the note) from attendance_audit_logs, so the person can see why.
  // Changes no figure; a failed lookup just leaves it out.
  let allowanceDecision: { action: string; at: Date; by: string | null; note: string | null } | null = null;
  if (attendancePlain && (dayStatus === TRAVEL_STATUS.PARTIAL_APPROVED || dayStatus === TRAVEL_STATUS.PARTIAL_REJECTED)) {
    try {
      const ev: any = await AttendanceAuditLog.findOne({
        where: { attendanceId: attendancePlain.id, eventType: { [Op.in]: ["TRAVEL_ALLOWANCE_APPROVED", "TRAVEL_ALLOWANCE_REJECTED"] } },
        attributes: ["eventType", "actorId", "message", "createdAt"],
        order: [["id", "DESC"]],
      });
      if (ev) {
        const actor: any = ev.actorId ? await User.findByPk(ev.actorId, { attributes: ["id", "firstName", "lastName"] }) : null;
        allowanceDecision = {
          action: ev.eventType === "TRAVEL_ALLOWANCE_APPROVED" ? "approved" : "rejected",
          at: ev.createdAt,
          by: actor ? [actor.firstName, actor.lastName].filter(Boolean).join(" ") || null : null,
          note: ev.message ?? null,
        };
      }
    } catch (err) {
      console.error("getSalesPersonTravelSummary: decision lookup failed (non-blocking):", err);
    }
  }

  return {
    attendance: attendancePlain,
    meetings: meetingsPlain,
    travelLogs,
    segments: segmentsWithLabels,
    totalDistanceKm: reportedDistanceKm,
    // Sum of the measured meeting legs, for the timeline (not a payable total).
    measuredLegsKm: totalDistanceKm,
    vehicleAllowanceRateApplied,
    vehicleAllowance,
    estimatedAllowance,
    heldAllowance,
    allowanceIsFinal,
    openMeetings,
    allowanceDecision,
    autoPunchedOut: !!attendance?.autoPunchedOut,
    distanceCalculationStatus: dayStatus,
  };
};

// Cap how many days a single range request can span — each day is a handful
// of plain DB reads (no external API calls), so this is a sanity/abuse guard
// rather than a real performance limit.
const MAX_TRAVEL_RANGE_DAYS = 62;

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Every date in [startDate, endDate] as "YYYY-MM-DD" strings, walked via
// UTC-midnight instants so DST-less plain date arithmetic can't skip/repeat
// a day regardless of the server's OS timezone.
const enumerateDateRange = (startDate: string, endDate: string): string[] => {
  const dates: string[] = [];
  const cursor = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  while (cursor.getTime() <= end.getTime()) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
};

// Multi-day travel summary — same per-day shape as getSalesPersonTravelSummary,
// returned as one entry per date in [startDate, endDate] (inclusive), plus a
// range-wide distance/allowance total. Self-service and admin per-user views
// share this, same as the single-date version above.
export const getSalesPersonTravelSummaryRange = async (
  userId: number,
  startDate: string,
  endDate: string,
  companyId?: number | null
) => {
  if (!DATE_ONLY_RE.test(startDate) || !DATE_ONLY_RE.test(endDate)) {
    throw new ServiceError("startDate and endDate must be in YYYY-MM-DD format");
  }
  if (endDate < startDate) {
    throw new ServiceError("endDate must be on or after startDate");
  }

  const dates = enumerateDateRange(startDate, endDate);
  if (dates.length > MAX_TRAVEL_RANGE_DAYS) {
    throw new ServiceError(`Date range too large — max ${MAX_TRAVEL_RANGE_DAYS} days per request`);
  }

  const days = await Promise.all(dates.map((date) => getSalesPersonTravelSummary(userId, date, companyId)));

  // Totals count only days whose distance/allowance is final, and say how
  // many days were left out, so a range total is never silently short.
  const finalDays = days.filter((d) => d.allowanceIsFinal);
  const totalDistanceKm = Number(finalDays.reduce((acc, d) => acc + (Number(d.totalDistanceKm) || 0), 0).toFixed(3));
  const totalVehicleAllowance = Number(finalDays.reduce((acc, d) => acc + (Number(d.vehicleAllowance) || 0), 0).toFixed(2));
  const notCalculatedDays = days.filter((d) => d.distanceCalculationStatus === "not_calculated" || d.distanceCalculationStatus === TRAVEL_STATUS.FAILED).length;
  const heldDays = days.filter((d) => d.distanceCalculationStatus === TRAVEL_STATUS.PARTIAL).length;
  const heldAllowance = Number(days.reduce((acc, d) => acc + (Number(d.heldAllowance) || 0), 0).toFixed(2));

  return {
    startDate,
    endDate,
    days: days.map((d, idx) => ({ date: dates[idx], ...d })),
    totalDistanceKm,
    totalVehicleAllowance,
    notCalculatedDays,
    heldDays,
    heldAllowance,
  };
};

export const calculateDrivingDistanceKm = calculateDrivingDistance;
