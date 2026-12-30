import { Op, QueryTypes } from "sequelize";
import {
  sequelize,
  User,
  Leave,
  CompanyLeave,
  Meeting,
  MeetingCompany,
  Task,
  Holiday,
  Branch,
  EmployeeExtraDetails,
} from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { dropFellowAdmins, getCompanyScopedChildUserIdsFast } from "../shared/userHierarchy";
import { userHasPermission } from "../../config/checkPermission";
import { getISTDateString } from "../shared/dateUtils";
import { OPEN_TASK_STATUS_VALUES, MEETING_SCHEDULED_STATUSES, normalizeTaskStatus } from "../employee360/employee360.rules";
import { OPEN_STATUSES as OPEN_LEAD_STATUSES } from "../lead/lead.constants";
import { resolveRange, celebrationsInRange, clipToRange, istDay, mergeHolidays } from "./teamCalendar.rules";

// ============================================================
// Team calendar — one date-wise view of what is happening in the team:
//   GET /admin/team-calendar?from=YYYY-MM-DD&to=YYYY-MM-DD   (≤ 62 days)
//
//   leave      approved + pending requests overlapping the range
//   meeting    booked (scheduled / pending) meetings in the range
//   holiday    company holidays
//   birthday / anniversary   from users.dob / dateOfJoining (day only)
//   task       open tasks due in the range
//   followup   open leads with their next follow-up in the range
//
// Who: admin / owner → the company; manager → themself + their team
// (the same team rule as Employee 360). Each kind also needs the caller's
// own "view" permission for that module; a kind they can't see is left out
// and listed in `hidden`. Read-only — nothing is written.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

export type CalendarKind = "leave" | "meeting" | "holiday" | "birthday" | "anniversary" | "task" | "followup";

export interface CalendarItem {
  id: string;
  kind: CalendarKind;
  date: string;          // YYYY-MM-DD (first day)
  endDate: string;       // YYYY-MM-DD (same as date unless it spans days)
  time: string | null;   // ISO instant for timed items (meetings)
  title: string;
  detail: string | null;
  status: string | null;
  person: { id: number; name: string } | null;
  link: string | null;   // page in the web app to open
}

const LIST_LIMIT = 500;
const ALLOWED_ROLES = ["super_admin", "admin", "user", "manager"];

const nameOf = (u: any) =>
  [u?.firstName, u?.lastName].map((s: any) => String(s ?? "").trim()).filter(Boolean).join(" ") || u?.email || (u?.id ? `User #${u.id}` : "Someone");

export const getTeamCalendar = async (caller: Caller, fromInput: unknown, toInput: unknown) => {
  if (!ALLOWED_ROLES.includes(caller.role)) throw new ServiceError("The team calendar is for admins and managers", 403);
  const companyId = Number(caller.companyId);
  if (!Number.isInteger(companyId) || companyId <= 0) throw new ServiceError("No active company is associated with your account", 403);

  const today = getISTDateString();
  const range = resolveRange(fromInput, toInput, today);

  // ── Who: the caller's company team (manager: their own team) + themself ──
  const team = await dropFellowAdmins(caller.userId, await getCompanyScopedChildUserIdsFast(caller.userId, companyId));
  const peopleIds = Array.from(new Set([caller.userId, ...team.map(Number)])).filter((id) => Number.isInteger(id) && id > 0);
  const people: any[] = peopleIds.length
    ? await (User as any).findAll({
        where: { id: { [Op.in]: peopleIds }, status: { [Op.ne]: "delete" } },
        attributes: ["id", "firstName", "lastName", "email", "dob", "status"],
        include: [{ model: EmployeeExtraDetails, as: "extraDetails", attributes: ["dateOfJoining"], required: false }],
      })
    : [];
  const ids = people.map((p) => Number(p.id));
  const personById = new Map(people.map((p) => [Number(p.id), { id: Number(p.id), name: nameOf(p) }]));
  const who = (id: unknown) => personById.get(Number(id)) ?? null;

  const can = (module: string) => userHasPermission(caller.userId, caller.role, module, "view");
  const [canLeave, canMeeting, canTask, canLead] = await Promise.all([can("leave"), can("meeting"), can("task"), can("lead")]);
  const hidden: CalendarKind[] = [];
  const items: CalendarItem[] = [];
  const idList = ids.length ? ids : [0];

  await Promise.all([
    // ── Leave ──
    (async () => {
      if (!canLeave) { hidden.push("leave"); return; }
      const rows: any[] = await (Leave as any).findAll({
        where: { employee_id: { [Op.in]: idList }, status: { [Op.in]: ["approved", "pending"] }, from_date: { [Op.lte]: range.to }, to_date: { [Op.gte]: range.from } },
        attributes: ["id", "employee_id", "from_date", "to_date", "status", "companyLeaveId", "leaveSession", "reason"],
        order: [["from_date", "ASC"]],
        limit: LIST_LIMIT,
      });
      const typeIds = [...new Set(rows.map((r) => r.companyLeaveId).filter(Boolean))];
      const types: any[] = typeIds.length ? await (CompanyLeave as any).findAll({ where: { id: { [Op.in]: typeIds } }, attributes: ["id", "leaveName"] }) : [];
      const typeName = new Map(types.map((t) => [t.id, t.leaveName]));
      for (const r of rows) {
        const start = String(r.from_date).slice(0, 10);
        const end = String(r.to_date || r.from_date).slice(0, 10);
        const clip = clipToRange(start, end, range.from, range.to);
        const type = typeName.get(r.companyLeaveId) || "Leave";
        items.push({
          id: `leave-${r.id}`, kind: "leave", date: clip.start, endDate: clip.end, time: null,
          title: type,
          detail: [start === end ? null : `${start} → ${end}`, r.reason].filter(Boolean).join(" · ") || null,
          status: r.status, person: who(r.employee_id), link: "/leave-requests",
        });
      }
    })(),

    // ── Meetings (booked) ──
    (async () => {
      if (!canMeeting) { hidden.push("meeting"); return; }
      const rows: any[] = await (Meeting as any).findAll({
        where: { userId: { [Op.in]: idList }, status: { [Op.in]: MEETING_SCHEDULED_STATUSES }, scheduledTime: { [Op.gte]: range.startAt, [Op.lt]: range.endBefore } },
        attributes: ["id", "userId", "status", "meetingPurpose", "scheduledTime", "meetingTimeIn"],
        include: [{ model: MeetingCompany, attributes: ["id", "companyName", "personName"], required: false }],
        order: [["scheduledTime", "ASC"]],
        limit: LIST_LIMIT,
      });
      const nowMs = Date.now();
      for (const r of rows) {
        const day = istDay(r.scheduledTime)!;
        const missed = !r.meetingTimeIn && new Date(r.scheduledTime).getTime() < nowMs;
        items.push({
          id: `meeting-${r.id}`, kind: "meeting", date: day, endDate: day, time: new Date(r.scheduledTime).toISOString(),
          title: r.MeetingCompany?.companyName ? `Meeting · ${r.MeetingCompany.companyName}` : "Client meeting",
          detail: [r.MeetingCompany?.personName, r.meetingPurpose].filter(Boolean).join(" · ") || null,
          status: missed ? "missed" : "scheduled", person: who(r.userId), link: `/meeting-details/${r.id}`,
        });
      }
    })(),

    // ── Holidays (everyone in the company sees them) ──
    (async () => {
      const rows: any[] = await (Holiday as any).findAll({
        where: { companyId, holidayDate: { [Op.between]: [range.from, range.to] } },
        attributes: ["id", "holidayName", "holidayDate", "holidayType", "branchId"],
        order: [["holidayDate", "ASC"]],
        limit: LIST_LIMIT,
      });
      // FIX: one row per branch made the same holiday appear once per branch.
      // One entry per day and name, listing the branches it applies to.
      const branchIds = [...new Set(rows.map((r) => r.branchId).filter((v) => v != null))];
      const branches: any[] = branchIds.length ? await (Branch as any).findAll({ where: { id: { [Op.in]: branchIds } }, attributes: ["id", "branchName"] }) : [];
      const branchName = new Map(branches.map((b) => [Number(b.id), b.branchName as string]));
      for (const h of mergeHolidays(rows, (id) => branchName.get(id) ?? null)) {
        items.push({
          id: `holiday-${h.id}`, kind: "holiday", date: h.date, endDate: h.date, time: null,
          title: h.name,
          detail: h.companyWide || !h.branches.length ? (h.type ? `${h.type} holiday` : null) : h.branches.join(", "),
          status: null, person: null, link: null,
        });
      }
    })(),

    // ── Tasks due ──
    (async () => {
      if (!canTask) { hidden.push("task"); return; }
      const rows: any[] = await (Task as any).findAll({
        where: { assignedTo: { [Op.in]: idList }, status: { [Op.in]: OPEN_TASK_STATUS_VALUES }, dueDate: { [Op.gte]: range.startAt, [Op.lt]: range.endBefore } },
        attributes: ["id", "title", "status", "priority", "dueDate", "assignedTo"],
        order: [["dueDate", "ASC"]],
        limit: LIST_LIMIT,
      });
      for (const r of rows) {
        const day = istDay(r.dueDate)!;
        items.push({
          id: `task-${r.id}`, kind: "task", date: day, endDate: day, time: null,
          title: r.title || "Task", detail: r.priority ? `${String(r.priority)} priority` : null,
          status: day < today ? "overdue" : normalizeTaskStatus(r.status), person: who(r.assignedTo), link: "/task-management",
        });
      }
    })(),

    // ── Lead follow-ups ── (raw SQL, like the Leads module; skipped if the table isn't there)
    (async () => {
      if (!canLead) { hidden.push("followup"); return; }
      try {
        const rows: any[] = await sequelize.query(
          `SELECT l."id", l."ownerId", l."status", l."nextFollowUpDate", mu."name" AS "customerName", mu."companyName" AS "customerCompany"
             FROM "leads" l
             JOIN "meeting_users" mu ON mu."id" = l."customerId"
            WHERE l."companyId" = :companyId
              AND l."ownerId" IN (:ids)
              AND l."status" IN (:open)
              AND l."nextFollowUpDate" BETWEEN :from AND :to
            ORDER BY l."nextFollowUpDate" ASC
            LIMIT ${LIST_LIMIT}`,
          { replacements: { companyId, ids: idList, open: OPEN_LEAD_STATUSES, from: range.from, to: range.to }, type: QueryTypes.SELECT }
        );
        for (const r of rows) {
          const day = String(r.nextFollowUpDate).slice(0, 10);
          items.push({
            id: `followup-${r.id}`, kind: "followup", date: day, endDate: day, time: null,
            title: `Follow up · ${r.customerCompany || r.customerName || "Lead"}`,
            detail: r.customerCompany && r.customerName ? r.customerName : null,
            status: r.status, person: who(r.ownerId), link: `/leads/${r.id}`,
          });
        }
      } catch (err: any) {
        if (/relation "leads" does not exist/i.test(String(err?.message))) { hidden.push("followup"); return; }
        throw err;
      }
    })(),
  ]);

  // ── Birthdays and work anniversaries (day only, never the year or age) ──
  for (const c of celebrationsInRange(
    people.map((p) => ({ id: Number(p.id), name: nameOf(p), dob: p.dob, joinedOn: p.extraDetails?.dateOfJoining ?? null })),
    range.from,
    range.to,
    today
  )) {
    items.push({
      id: `${c.kind}-${c.userId}-${c.date}`, kind: c.kind, date: c.date, endDate: c.date, time: null,
      title: c.kind === "birthday" ? `${c.name}'s birthday` : `${c.name} · ${c.years} year${c.years === 1 ? "" : "s"} at work`,
      detail: null, status: null, person: { id: c.userId, name: c.name }, link: null,
    });
  }

  const ORDER: CalendarKind[] = ["holiday", "leave", "meeting", "followup", "task", "birthday", "anniversary"];
  items.sort((a, b) => a.date.localeCompare(b.date) || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || String(a.time ?? "").localeCompare(String(b.time ?? "")));

  const counts = items.reduce<Record<string, number>>((acc, i) => ({ ...acc, [i.kind]: (acc[i.kind] || 0) + 1 }), {});
  return { range: { from: range.from, to: range.to, days: range.days }, today, people: ids.length, items, counts, hidden };
};
