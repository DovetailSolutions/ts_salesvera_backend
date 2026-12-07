import * as XLSX from "xlsx";
import { Op, QueryTypes } from "sequelize";
import { sequelize, MeetingUser, User } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { getCompanyScopedChildUserIdsFast } from "../shared/userHierarchy";
import {
  Actor,
  DEFAULT_COUNTRY_CODE,
  normalizeEmail,
  normalizeIndianMobile,
  resolveCompanyClientScope,
} from "./client.service";

// ============================================================
// Client import / export for admins, the owner and managers.
//
//   GET  /admin/clients/export?format=xlsx|csv   (also /api/…)
//        admin / owner → their own clients + their team's
//        manager       → only the clients they added themselves
//   GET  /admin/clients/import/template?format=xlsx|csv
//   POST /admin/clients/import/validate  multipart "file" (.csv / .xlsx)
//   POST /admin/clients/import           same file → saves
//
// Import rules are the ones "Add client" uses (client.service.ts
// createClient): Client Name, Company Name, State and Country required;
// valid e-mail; 10-digit Indian mobile (+91 only for now). A row whose
// e-mail or mobile already belongs to a client of the company (or appears
// earlier in the file) is SKIPPED and reported — so an exported file can be
// re-uploaded to add only the new rows. Any other error stops the whole
// import: nothing is saved until every remaining row is valid.
// Imported clients belong to the uploader (like "Add client").
// ============================================================

const ROLES = ["admin", "user", "manager", "super_admin"];
export const CLIENT_COLUMNS = [
  "Client Name", "Company Name", "Mobile", "Email", "Customer Type",
  "Address", "City", "State", "Pincode", "Country", "GST Number", "PAN Number",
];
const EXPORT_EXTRA = ["Country Code", "Added By", "Created On"];
const MAX_ROWS = 2000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INDIA_MOBILE_RE = /^[6-9]\d{9}$/;
// Business / Individual (the "Add client" form); "new" / "existing" are
// older values still on some clients, so an exported file re-imports.
const CUSTOMER_TYPES: Record<string, string> = { business: "Business", individual: "Individual", new: "new", existing: "existing" };

const ALIASES: Record<string, string[]> = {
  name: ["clientname", "name", "contactname", "contactperson", "personname", "client"],
  companyName: ["companyname", "company", "firm", "businessname", "organisation", "organization"],
  mobile: ["mobile", "mobilenumber", "phone", "phonenumber", "contactnumber", "mobileno", "phoneno"],
  email: ["email", "emailid", "emailaddress", "mail"],
  customerType: ["customertype", "type", "clienttype"],
  address: ["address", "streetaddress", "addressline"],
  city: ["city", "town"],
  state: ["state"],
  pincode: ["pincode", "pin", "zip", "zipcode", "postalcode"],
  country: ["country"],
  gstNumber: ["gstnumber", "gst", "gstin"],
  panNumber: ["pannumber", "pan"],
};
const norm = (h: unknown) => String(h ?? "").toLowerCase().replace(/[^a-z]/g, "");

const requireRole = (actor: Actor) => {
  if (!ROLES.includes(actor.role)) throw new ServiceError("Only an admin, the owner or a manager can import or export clients", 403);
};

/** Whose clients the caller exports: manager → own; admin / owner → own + team. */
const exportOwnerIds = async (actor: Actor): Promise<number[]> => {
  if (actor.role === "manager") return [actor.userId];
  const team = await getCompanyScopedChildUserIdsFast(actor.userId, actor.companyId ?? null);
  return Array.from(new Set([actor.userId, ...team.map(Number)]));
};

const istDate = (d: any) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10) : "");
const nameOf = (u: any) => [u?.firstName, u?.lastName].map((s: any) => (s ?? "").trim()).filter(Boolean).join(" ") || u?.email || "";

const toFile = (rows: any[][], sheetName: string, base: string, format: string) => {
  const fmt = (format || "xlsx").toLowerCase();
  if (!["csv", "xlsx"].includes(fmt)) throw new ServiceError("format must be csv or xlsx");
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  if (fmt === "csv") {
    return { filename: `${base}.csv`, contentType: "text/csv; charset=utf-8", body: Buffer.from("﻿" + XLSX.utils.sheet_to_csv(sheet), "utf8") };
  }
  sheet["!cols"] = rows[0].map((h: string) => ({ wch: Math.max(12, String(h).length + 4) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, sheetName);
  return {
    filename: `${base}.xlsx`,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    body: XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer,
  };
};

// ── Export / template ─────────────────────────────────────────────────────
export const exportClients = async (actor: Actor, query: any) => {
  requireRole(actor);
  const owners = await exportOwnerIds(actor);
  const clients: any[] = await (MeetingUser as any).findAll({
    where: { userId: { [Op.in]: owners } },
    order: [["companyName", "ASC"], ["name", "ASC"]],
  });
  const users: any[] = owners.length
    ? await (User as any).findAll({ where: { id: { [Op.in]: owners } }, attributes: ["id", "firstName", "lastName", "email"] })
    : [];
  const addedBy = new Map(users.map((u) => [Number(u.id), nameOf(u)]));
  const rows = clients.map((c) => [
    c.name || "", c.companyName || "", c.mobile || "", c.email || "", c.customerType || "",
    c.address || "", c.city || "", c.state || "", c.pincode || "", c.country || "", c.gstNumber || "", c.panNumber || "",
    c.countryCode || DEFAULT_COUNTRY_CODE, addedBy.get(Number(c.userId)) || "", istDate(c.createdAt),
  ]);
  const stamp = istDate(new Date());
  return { ...toFile([[...CLIENT_COLUMNS, ...EXPORT_EXTRA], ...rows], "Clients", `clients-${stamp}`, query?.format), count: rows.length };
};

export const clientTemplate = (actor: Actor, query: any) => {
  requireRole(actor);
  return toFile(
    [
      CLIENT_COLUMNS,
      ["Ankit Sharma", "SkyTech Pvt Ltd", "9876543210", "ankit@skytech.in", "Business", "12 MG Road", "Mohali", "Punjab", "160055", "India", "03AAAAA1234A1Z5", "AAAAA1234A"],
    ],
    "Clients",
    "clients-template",
    query?.format
  );
};

// ── Import ────────────────────────────────────────────────────────────────
const readGrid = (file: any): string[][] => {
  if (!file?.buffer || !file.size) throw new ServiceError("Please upload a CSV or Excel file");
  const isExcel = String(file.originalname || "").toLowerCase().endsWith(".xlsx");
  let wb: XLSX.WorkBook;
  try {
    wb = isExcel
      ? XLSX.read(file.buffer, { type: "buffer" })
      : XLSX.read(file.buffer.toString("utf8").replace(/^﻿/, ""), { type: "string", raw: true });
  } catch {
    throw new ServiceError("The file couldn't be read. Save it as .csv or .xlsx and try again.");
  }
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) throw new ServiceError("The file is empty");
  return (XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "", blankrows: true }) as any[][]).map((r) =>
    r.map((c) => String(c ?? "").trim())
  );
};

interface RowError { row: number; messages: string[] }
interface Skipped { row: number; name: string; reason: string }

const checkFile = async (actor: Actor, file: any) => {
  requireRole(actor);
  const grid = readGrid(file);
  const headerIndex = grid.findIndex((r) => r.some((c) => c !== ""));
  if (headerIndex === -1) throw new ServiceError("The file is empty");
  const col: Record<string, number> = {};
  const unknownColumns: string[] = [];
  grid[headerIndex].forEach((h, i) => {
    const n = norm(h);
    if (!n) return;
    const field = Object.keys(ALIASES).find((k) => ALIASES[k].includes(n));
    if (field && col[field] === undefined) col[field] = i;
    else if (!field) unknownColumns.push(h);
  });
  const missing = ["name", "companyName", "state"].filter((f) => col[f] === undefined);
  if (missing.length) {
    const label: Record<string, string> = { name: "Client Name", companyName: "Company Name", state: "State" };
    throw new ServiceError(`Missing required column(s): ${missing.map((m) => label[m]).join(", ")}. Download the template for the expected format.`);
  }
  const dataRows = grid
    .map((cells, i) => ({ line: i + 1, cells }))
    .slice(headerIndex + 1)
    .filter(({ cells }) => cells.some((c) => c !== ""));
  if (!dataRows.length) throw new ServiceError("The file has no client rows");
  if (dataRows.length > MAX_ROWS) throw new ServiceError(`At most ${MAX_ROWS} clients per file (this one has ${dataRows.length})`);
  const get = (cells: string[], f: string) => (col[f] === undefined ? "" : String(cells[col[f]] ?? "").trim());

  // Existing e-mails / mobiles in the company — same scope as "Add client".
  let ownerIds: number[] | null = null;
  if (actor.companyId) {
    const scope = await resolveCompanyClientScope(Number(actor.companyId));
    scope.ownerIds.add(Number(actor.userId));
    ownerIds = Array.from(scope.ownerIds);
  }
  const existing: any[] = await sequelize.query(
    `SELECT LOWER(TRIM("email")) AS email, RIGHT(REGEXP_REPLACE(COALESCE("mobile", ''), '[^0-9]', '', 'g'), 10) AS mobile,
            LOWER(TRIM(COALESCE("name", ''))) || '|' || LOWER(TRIM(COALESCE("companyName", ''))) AS "nameKey"
       FROM "meeting_users" ${ownerIds ? `WHERE "user_id" IN (:ownerIds)` : ""}`,
    { replacements: { ownerIds }, type: QueryTypes.SELECT }
  );
  const takenEmail = new Set(existing.map((r) => r.email).filter(Boolean));
  const takenMobile = new Set(existing.map((r) => r.mobile).filter((m: string) => m && m.length === 10));
  // Same client name + company name (for clients with no e-mail / mobile).
  const takenName = new Set(existing.map((r) => r.nameKey).filter((k: string) => k && k !== "|"));
  const keyOf = (name: string, company: string) => `${name.trim().toLowerCase()}|${company.trim().toLowerCase()}`;

  const errors: RowError[] = [];
  const skipped: Skipped[] = [];
  const valid: any[] = [];
  const fileEmail = new Map<string, number>();
  const fileMobile = new Map<string, number>();
  const fileName = new Map<string, number>();

  for (const { line, cells } of dataRows) {
    const m: string[] = [];
    const name = get(cells, "name");
    const companyName = get(cells, "companyName");

    // Already a client (or earlier in this file) → skipped before any other
    // check, so an exported file (older clients may lack fields that are
    // required today) re-uploads cleanly.
    const emailKey = normalizeEmail(get(cells, "email"));
    const mobileKey = normalizeIndianMobile(get(cells, "mobile"));
    const nameKey = name ? keyOf(name, companyName) : "";
    const dupReason =
      (emailKey && takenEmail.has(emailKey) && "email already belongs to a client") ||
      (mobileKey && mobileKey.length === 10 && takenMobile.has(mobileKey) && "mobile already belongs to a client") ||
      (nameKey && takenName.has(nameKey) && "a client with this name and company already exists") ||
      (emailKey && fileEmail.has(emailKey) && `same email as row ${fileEmail.get(emailKey)}`) ||
      (mobileKey && fileMobile.has(mobileKey) && `same mobile as row ${fileMobile.get(mobileKey)}`) ||
      (nameKey && fileName.has(nameKey) && `same client and company as row ${fileName.get(nameKey)}`) ||
      null;
    if (dupReason) {
      skipped.push({ row: line, name: companyName ? `${name} (${companyName})` : name, reason: dupReason });
      continue;
    }

    const state = get(cells, "state");
    const country = get(cells, "country") || "India";
    if (!name) m.push("Client Name is required");
    if (!companyName) m.push("Company Name is required");
    if (!state) m.push("State is required");
    for (const [v, label] of [[name, "Client Name"], [companyName, "Company Name"]] as const) if (v.length > 255) m.push(`${label} must be 255 characters or fewer`);

    const email = normalizeEmail(get(cells, "email"));
    if (email && (!EMAIL_RE.test(email) || email.length > 255)) m.push(`Email "${get(cells, "email")}" is not valid`);
    const mobileText = get(cells, "mobile");
    const mobile = normalizeIndianMobile(mobileText);
    if (mobile && !INDIA_MOBILE_RE.test(mobile)) m.push(`Mobile "${mobileText}" is not a valid 10-digit Indian number`);

    const typeText = get(cells, "customerType");
    const customerType = typeText ? CUSTOMER_TYPES[typeText.toLowerCase()] : "Business";
    if (!customerType) m.push(`Customer Type must be Business or Individual (got "${typeText}")`);
    const pincode = get(cells, "pincode");
    if (pincode && !/^\d{6}$/.test(pincode)) m.push(`Pincode "${pincode}" must be 6 digits`);

    if (m.length) {
      errors.push({ row: line, messages: m });
      continue;
    }

    if (email) fileEmail.set(email, line);
    if (mobile) fileMobile.set(mobile, line);
    fileName.set(keyOf(name, companyName), line);

    valid.push({
      row: line,
      name,
      companyName,
      email,
      mobile,
      countryCode: DEFAULT_COUNTRY_CODE,
      customerType,
      address: get(cells, "address") || null,
      city: get(cells, "city") || null,
      state,
      pincode: pincode || null,
      country,
      gstNumber: get(cells, "gstNumber").toUpperCase() || null,
      panNumber: get(cells, "panNumber").toUpperCase() || null,
    });
  }

  return {
    report: {
      totalRows: dataRows.length,
      newRows: valid.length,
      skippedRows: skipped.length,
      invalidRows: errors.length,
      errors,
      skipped,
      unknownColumns: unknownColumns.filter((h) => !EXPORT_EXTRA.map(norm).includes(norm(h))),
      preview: valid.slice(0, 20).map(({ row, name, companyName, mobile, email, city, state }) => ({ row, name, companyName, mobile, email, city, state })),
    },
    valid,
  };
};

export const validateClientImport = async (actor: Actor, file: any) => (await checkFile(actor, file)).report;

export const importClients = async (actor: Actor, file: any) => {
  const { report, valid } = await checkFile(actor, file);
  if (report.invalidRows > 0) {
    throw new ServiceError(`Nothing was imported — ${report.invalidRows} row(s) have errors. Fix them and upload again.`, 400, { ...report });
  }
  if (!valid.length) {
    throw new ServiceError("Nothing to import — every client in the file already exists", 400, { ...report, code: "NOTHING_TO_IMPORT" });
  }
  await sequelize.transaction(async (transaction) => {
    await (MeetingUser as any).bulkCreate(
      valid.map(({ row, ...v }) => ({ ...v, userId: actor.userId, status: "draft" })),
      { transaction }
    );
  });
  return { ...report, created: valid.length };
};
