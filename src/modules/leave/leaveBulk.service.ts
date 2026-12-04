import * as XLSX from "xlsx";
import { Op, QueryTypes } from "sequelize";
import { User, EmployeeExtraDetails, EmployeeLeaveTypeBalance, sequelize } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { dropFellowAdmins, getCompanyScopedChildUserIds } from "../shared/userHierarchy";
import { getISTDateString } from "../shared/dateUtils";
import * as LeaveRepo from "./leave.repository";
import { parseLeaveFile, renderLeavePdf, LeaveTypeRef, ParsedRow } from "./leaveBulk.parse";

// ============================================================
// Bulk leave balances from a file — a different count for every employee.
//
//   GET  /admin/leave-balance/bulk/template?format=csv|xlsx|pdf&year=
//        the caller's team, one row each, one column per leave type, filled
//        with the current balance (blank = not set yet).
//   POST /admin/leave-balance/bulk/validate   (file, year) → per-row report,
//        nothing saved.
//   POST /admin/leave-balance/bulk/import     (file, year) → saves every row
//        in one transaction, or nothing when any row has an error.
//
// Same rules as the single "Assign leave balance" (leave.service.ts
// assignLeaveBalance): only the caller's own company team, each count from 0
// up to that leave type's leavesPerYear, earned Comp Off left alone. A blank
// cell (or "-") leaves that balance as it is.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

type LeaveTypeInfo = LeaveTypeRef & { max: number; carryForward: boolean; carryForwardLimit: number; earned: boolean };

interface TeamMember {
  id: number;
  name: string;
  email: string;
  role: string;
  status: string;
  displayId: string; // company Employee ID (DVT164) else EMP code
  keys: string[]; // every ID the person can be matched by, upper-case
}

const resolveYear = (year: unknown) => {
  const y = year === undefined || year === null || year === "" ? Number(getISTDateString().slice(0, 4)) : Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw new ServiceError("Year must be between 2000 and 2100");
  return y;
};

const loadContext = async (caller: Caller, yearInput: unknown) => {
  if (!caller.companyId) throw new ServiceError("Select a company first — leave types belong to a company");
  const year = resolveYear(yearInput);

  const types: any[] = await LeaveRepo.findCompanyLeaveTypesForCompany(caller.companyId);
  if (types.length === 0) throw new ServiceError("This company has no leave types set up yet");
  const [earning]: any[] = await sequelize.query(
    `SELECT 1 FROM attendance_policies WHERE "companyId" = :companyId AND config->'compOff'->>'enabled' = 'true' LIMIT 1`,
    { replacements: { companyId: Number(caller.companyId) }, type: QueryTypes.SELECT }
  );
  // Two types with the same name would make the columns ambiguous — add the code.
  const nameCount = new Map<string, number>();
  types.forEach((t) => nameCount.set(String(t.leaveName).trim().toLowerCase(), (nameCount.get(String(t.leaveName).trim().toLowerCase()) || 0) + 1));
  const leaveTypes: LeaveTypeInfo[] = types.map((t) => {
    const base = String(t.leaveName).trim();
    return {
      id: Number(t.id),
      name: (nameCount.get(base.toLowerCase()) || 0) > 1 && t.leaveCode ? `${base} (${t.leaveCode})` : base,
      code: t.leaveCode ?? null,
      max: Number(t.leavesPerYear) || 0,
      carryForward: !!t.carryForward,
      carryForwardLimit: Number(t.carryForwardLimit) || 0,
      earned: !!earning && base.toLowerCase() === "comp off",
    };
  });

  const teamIds = await dropFellowAdmins(caller.userId, await getCompanyScopedChildUserIds(caller.userId, caller.companyId));
  const ids = Array.from(new Set([...teamIds.map(Number), caller.userId]));
  const users: any[] = await (User as any).findAll({
    where: { id: { [Op.in]: ids }, status: { [Op.ne]: "delete" } },
    attributes: ["id", "firstName", "lastName", "email", "role", "status", "employeeCode"],
    include: [{ model: EmployeeExtraDetails, as: "extraDetails", attributes: ["employeeIdExternal"], required: false }],
  });
  const team: TeamMember[] = users.map((u) => {
    const ext = u.extraDetails?.employeeIdExternal ? String(u.extraDetails.employeeIdExternal).trim() : "";
    const code = u.employeeCode ? String(u.employeeCode).trim() : "";
    return {
      id: Number(u.id),
      name: [u.firstName, u.lastName].map((s: any) => (s ?? "").trim()).filter(Boolean).join(" ") || u.email,
      email: String(u.email || "").trim(),
      role: u.role,
      status: u.status,
      displayId: ext || code || `#${u.id}`,
      keys: [ext, code, `#${u.id}`].filter(Boolean).map((k) => k.toUpperCase()),
    };
  });

  const balances: any[] = await (EmployeeLeaveTypeBalance as any).findAll({
    where: { employeeId: { [Op.in]: team.map((m) => m.id) }, year },
    attributes: ["id", "employeeId", "companyLeaveId", "allocated"],
  });
  const current = new Map<string, number>(balances.map((b) => [`${b.employeeId}:${b.companyLeaveId}`, Number(b.allocated)]));

  return { year, leaveTypes, team, current };
};

// ── Template ───────────────────────────────────────────────────────────────
export const buildTemplate = async (caller: Caller, format: string, yearInput: unknown) => {
  const fmt = (format || "csv").toLowerCase();
  if (!["csv", "xlsx", "pdf"].includes(fmt)) throw new ServiceError("format must be csv, xlsx or pdf");
  const { year, leaveTypes, team, current } = await loadContext(caller, yearInput);
  const columns = leaveTypes.filter((lt) => !lt.earned);
  const people = team
    .filter((m) => m.id !== caller.userId && (m.role === "employee" || m.role === "manager") && m.status === "active")
    .sort((a, b) => a.name.localeCompare(b.name));

  const header = ["Employee ID", "Employee Name", "Email", ...columns.map((c) => c.name)];
  const cell = (m: TeamMember, lt: LeaveTypeInfo) => {
    const v = current.get(`${m.id}:${lt.id}`);
    return v === undefined ? "" : String(v);
  };
  const rows = people.map((m) => [m.displayId, m.name, m.email, ...columns.map((lt) => cell(m, lt))]);
  const base = `leave-balances-${year}`;

  if (fmt === "csv" || fmt === "xlsx") {
    const sheet = XLSX.utils.aoa_to_sheet([header, ...rows]);
    if (fmt === "csv") {
      return { filename: `${base}.csv`, contentType: "text/csv; charset=utf-8", body: Buffer.from("﻿" + XLSX.utils.sheet_to_csv(sheet), "utf8") };
    }
    sheet["!cols"] = header.map((h, i) => ({ wch: i === 2 ? 34 : Math.max(12, h.length + 2) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, "Leave balances");
    const body = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
    return { filename: `${base}.xlsx`, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", body };
  }

  const body = await renderLeavePdf(
    `Leave balances ${year}`,
    `Write the number of days in each leave column (or "-" to leave it unchanged). Max per year: ${columns.map((c) => `${c.name} ${c.max}`).join(", ")}.`,
    header,
    rows
  );
  return { filename: `${base}.pdf`, contentType: "application/pdf", body };
};

// ── Validate / import ──────────────────────────────────────────────────────
export interface RowReport {
  row: number;
  employeeId: number | null;
  employee: string | null;
  identifier: string | null;
  changes: { leaveTypeId: number; leaveName: string; from: number | null; to: number }[];
  errors: string[];
  warnings: string[];
}

const fmtNum = (n: number) => (Number.isInteger(n) ? String(n) : String(n));

const checkFile = async (caller: Caller, file: any, yearInput: unknown) => {
  const ctx = await loadContext(caller, yearInput);
  const parsed = await parseLeaveFile(file, ctx.leaveTypes);
  const typeById = new Map(ctx.leaveTypes.map((lt) => [lt.id, lt]));

  const byKey = new Map<string, TeamMember>();
  const byEmail = new Map<string, TeamMember>();
  for (const m of ctx.team) {
    m.keys.forEach((k) => byKey.set(k, m));
    if (m.email) byEmail.set(m.email.toLowerCase(), m);
  }

  const seen = new Map<number, number>(); // userId -> first row
  const reports: RowReport[] = parsed.rows.map((r: ParsedRow) => {
    const rep: RowReport = {
      row: r.row,
      employeeId: null,
      employee: null,
      identifier: r.employeeId || r.email || null,
      changes: [],
      errors: [],
      warnings: [],
    };
    if (r.error) rep.errors.push(r.error);

    const byIdMatch = r.employeeId ? byKey.get(r.employeeId.trim().toUpperCase()) : undefined;
    const byEmailMatch = r.email ? byEmail.get(r.email.trim().toLowerCase()) : undefined;
    let member: TeamMember | undefined;
    if (!r.employeeId && !r.email) rep.errors.push("Employee ID or Email is required");
    else if (r.employeeId && r.email && byIdMatch && byEmailMatch && byIdMatch.id !== byEmailMatch.id) {
      rep.errors.push(`Employee ID ${r.employeeId} and email ${r.email} belong to different people`);
    } else {
      member = byIdMatch || byEmailMatch;
      if (!member) rep.errors.push(`${r.employeeId || r.email} is not in your team`);
    }

    if (member) {
      rep.employeeId = member.id;
      rep.employee = member.name;
      if (member.status !== "active") rep.warnings.push("This person's account is inactive");
      const first = seen.get(member.id);
      if (first !== undefined) rep.errors.push(`${member.name} is listed twice (rows ${first} and ${r.row})`);
      else seen.set(member.id, r.row);
    }

    for (const [ltId, raw] of r.values) {
      const lt = typeById.get(ltId)!;
      const text = String(raw ?? "").trim();
      if (text === "" || text === "-") continue;
      if (lt.earned) {
        rep.warnings.push(`${lt.name} is earned from attendance here, so its column is ignored`);
        continue;
      }
      const n = Number(text);
      if (!/^\d+(\.\d+)?$/.test(text) || !Number.isFinite(n)) {
        rep.errors.push(`${lt.name}: "${text}" is not a number`);
        continue;
      }
      if (Math.round(n * 2) !== n * 2) {
        rep.errors.push(`${lt.name}: use whole or half days (e.g. 2 or 2.5), not ${text}`);
        continue;
      }
      if (n > lt.max) {
        rep.errors.push(`${lt.name}: ${fmtNum(n)} is more than this company's limit of ${lt.max} per year`);
        continue;
      }
      if (member) {
        const from = ctx.current.get(`${member.id}:${lt.id}`);
        if (from === n) continue; // already that value
        rep.changes.push({ leaveTypeId: lt.id, leaveName: lt.name, from: from ?? null, to: n });
      }
    }
    if (rep.errors.length === 0 && rep.changes.length === 0) rep.warnings.push("Nothing to change");
    return rep;
  });

  const summary = {
    year: ctx.year,
    format: parsed.format,
    leaveTypes: parsed.leaveColumns.map((c) => ({ id: c.id, name: c.name, max: typeById.get(c.id)!.max })),
    ignoredColumns: parsed.unknownColumns,
    totalRows: reports.length,
    errorRows: reports.filter((r) => r.errors.length).length,
    readyRows: reports.filter((r) => !r.errors.length && r.changes.length).length,
    unchangedRows: reports.filter((r) => !r.errors.length && !r.changes.length).length,
    totalChanges: reports.reduce((s, r) => s + (r.errors.length ? 0 : r.changes.length), 0),
    rows: reports,
  };
  return { ctx, summary };
};

export const validateBulkLeave = async (caller: Caller, file: any, year: unknown) => (await checkFile(caller, file, year)).summary;

export const importBulkLeave = async (caller: Caller, file: any, year: unknown) => {
  const { ctx, summary } = await checkFile(caller, file, year);
  if (summary.errorRows > 0) {
    throw new ServiceError(
      `${summary.errorRows} row(s) have errors — nothing was saved. Fix them and upload again.`,
      400,
      { code: "VALIDATION_FAILED", ...summary }
    );
  }
  if (summary.totalChanges === 0) throw new ServiceError("Nothing to change — every balance in the file is already set", 400, { code: "NOTHING_TO_CHANGE", ...summary });

  const typeById = new Map(ctx.leaveTypes.map((lt) => [lt.id, lt]));
  await sequelize.transaction(async (t) => {
    for (const r of summary.rows) {
      for (const c of r.changes) {
        const where = { employeeId: r.employeeId!, companyLeaveId: c.leaveTypeId, year: ctx.year };
        const existing: any = await (EmployeeLeaveTypeBalance as any).findOne({ where, transaction: t, lock: t.LOCK.UPDATE });
        if (existing) {
          existing.allocated = c.to;
          existing.assignedBy = caller.userId;
          await existing.save({ transaction: t });
          continue;
        }
        // New balance: carry forward from last year exactly like the single assign does.
        const lt = typeById.get(c.leaveTypeId)!;
        let carriedForward = 0;
        if (lt.carryForward) {
          const prior: any = await (EmployeeLeaveTypeBalance as any).findOne({
            where: { employeeId: r.employeeId!, companyLeaveId: c.leaveTypeId, year: ctx.year - 1 },
            transaction: t,
          });
          if (prior) {
            const available = Math.max(0, Number(prior.allocated) + Number(prior.carriedForward) - Number(prior.used));
            carriedForward = Math.min(available, lt.carryForwardLimit);
          }
        }
        await (EmployeeLeaveTypeBalance as any).create(
          { ...where, allocated: c.to, used: 0, carriedForward, assignedBy: caller.userId },
          { transaction: t }
        );
      }
    }
  });
  return { ...summary, saved: true, savedEmployees: summary.readyRows, savedBalances: summary.totalChanges };
};
