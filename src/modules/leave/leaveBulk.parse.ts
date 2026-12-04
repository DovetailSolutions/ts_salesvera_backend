import * as XLSX from "xlsx";
import { PDFParse } from "pdf-parse";
import PDFDocument from "pdfkit";
import { ServiceError } from "../shared/serviceError";

// ============================================================
// Reading a bulk leave-balance file (CSV, Excel or PDF) into rows of
// { identifier, values per leave type }. Pure parsing — no database — so it
// is unit-testable on its own (tests/unit/leaveBulkParse.test.mjs).
//
// CSV / Excel: first non-empty row is the header. One column identifies the
// person (Employee ID and/or Email); every other column whose header matches
// a leave type name (or code, "Sick" = "Sick Leave") is a leave count.
// A blank cell (or "-") leaves that balance unchanged.
//
// PDF: there are no real cells, only text lines. The header line is the
// first one naming a leave type; leave columns are taken in the order the
// names appear on it. A data line is one that starts with an identifier
// (an e-mail, or a code with a digit such as DVT164) and ends with one value
// per leave column — so in a PDF every leave column needs a number or "-".
// ============================================================

export interface LeaveTypeRef {
  id: number;
  name: string;
  code?: string | null;
}

export interface ParsedRow {
  row: number; // 1-based line/row number in the file, as people see it
  employeeId: string | null; // the Employee ID cell (DVT164 / EMP00045)
  email: string | null;
  values: Map<number, string>; // leaveTypeId -> raw cell text (blank = unchanged)
  error?: string; // a row the parser could not read
}

export interface ParsedFile {
  format: "csv" | "xlsx" | "pdf";
  leaveColumns: LeaveTypeRef[]; // leave types found in the header, in order
  unknownColumns: string[]; // header cells that matched nothing (ignored)
  rows: ParsedRow[];
}

export const BULK_LEAVE_MAX_ROWS = 2000;

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const normLeave = (s: unknown) => norm(s).replace(/leaves?$/, "");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_HEADERS = new Set(["employeeid", "empid", "employeecode", "empcode", "id", "code", "staffid"]);
const EMAIL_HEADERS = new Set(["email", "emailid", "emailaddress", "mail"]);
const NAME_HEADERS = new Set(["name", "employeename", "employee", "fullname", "firstname", "lastname", "role", "sno", "srno", "no", "s"]);

/** Which leave type a header cell names, if any. */
export const matchLeaveHeader = (header: string, leaveTypes: LeaveTypeRef[]): LeaveTypeRef | null => {
  const h = norm(header);
  if (!h) return null;
  const hl = normLeave(header);
  // "PL" for "Paid Leave" — only when no other type has the same initials.
  const byInitials = leaveTypes.filter((lt) => initials(lt.name) === h);
  return (
    leaveTypes.find((lt) => norm(lt.name) === h) ||
    leaveTypes.find((lt) => lt.code && norm(lt.code) === h) ||
    leaveTypes.find((lt) => hl && normLeave(lt.name) === hl) ||
    (byInitials.length === 1 && h.length >= 2 ? byInitials[0] : null) ||
    null
  );
};

const initials = (name: string) =>
  String(name || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join("");

const extOf = (name: string) => {
  const n = (name || "").toLowerCase();
  if (n.endsWith(".csv")) return "csv";
  if (n.endsWith(".xlsx")) return "xlsx";
  if (n.endsWith(".pdf")) return "pdf";
  return null;
};

// ── CSV / Excel ─────────────────────────────────────────────────────────────
const readGrid = (buffer: Buffer, format: "csv" | "xlsx"): string[][] => {
  let workbook: XLSX.WorkBook;
  try {
    if (format === "xlsx") workbook = XLSX.read(buffer, { type: "buffer" });
    else {
      const text = buffer.toString("utf8").replace(/^﻿/, "");
      workbook = XLSX.read(text, { type: "string", raw: true });
    }
  } catch {
    throw new ServiceError("The file couldn't be read. Save it as .csv, .xlsx or .pdf and try again.");
  }
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new ServiceError("The file is empty");
  return (XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "", blankrows: true }) as any[][]).map((r) =>
    r.map((c) => String(c ?? "").trim())
  );
};

const parseGrid = (grid: string[][], leaveTypes: LeaveTypeRef[], format: "csv" | "xlsx"): ParsedFile => {
  const headerIndex = grid.findIndex((r) => r.some((c) => c !== ""));
  if (headerIndex === -1) throw new ServiceError("The file is empty");
  const header = grid[headerIndex];

  let idCol = -1;
  let emailCol = -1;
  const leaveCols: { col: number; lt: LeaveTypeRef }[] = [];
  const unknownColumns: string[] = [];
  header.forEach((cell, col) => {
    const h = norm(cell);
    if (!h) return;
    if (idCol === -1 && ID_HEADERS.has(h)) return void (idCol = col);
    if (emailCol === -1 && EMAIL_HEADERS.has(h)) return void (emailCol = col);
    const lt = matchLeaveHeader(cell, leaveTypes);
    if (lt) {
      if (leaveCols.some((c) => c.lt.id === lt.id)) throw new ServiceError(`The column for "${lt.name}" appears twice in the header`);
      return void leaveCols.push({ col, lt });
    }
    if (!NAME_HEADERS.has(h)) unknownColumns.push(cell);
  });

  if (idCol === -1 && emailCol === -1) {
    throw new ServiceError('The header needs an "Employee ID" or "Email" column. Download the template to get the right format.');
  }
  if (leaveCols.length === 0) {
    throw new ServiceError(
      `No leave columns found. Name the columns after your leave types: ${leaveTypes.map((l) => l.name).join(", ")}.`
    );
  }

  const rows: ParsedRow[] = [];
  for (let i = headerIndex + 1; i < grid.length; i++) {
    const r = grid[i];
    if (!r || r.every((c) => c === "")) continue;
    const values = new Map<number, string>();
    for (const { col, lt } of leaveCols) values.set(lt.id, r[col] ?? "");
    rows.push({
      row: i + 1,
      employeeId: idCol >= 0 ? r[idCol] || null : null,
      email: emailCol >= 0 ? r[emailCol] || null : null,
      values,
    });
  }
  return { format, leaveColumns: leaveCols.map((c) => c.lt), unknownColumns, rows };
};

// ── PDF ─────────────────────────────────────────────────────────────────────
const pdfLines = async (buffer: Buffer): Promise<string[]> => {
  try {
    const parser = new PDFParse({ data: new Uint8Array(buffer) });
    const result = await parser.getText();
    return String(result.text || "")
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean);
  } catch {
    throw new ServiceError("The PDF couldn't be read. Make sure it is a text PDF (not a scanned image) and try again.");
  }
};

const isValueToken = (t: string) => t === "-" || /^\d+(\.\d+)?$/.test(t);
const isIdentifierToken = (t: string) => EMAIL_RE.test(t) || (/\d/.test(t) && /^[A-Za-z0-9][A-Za-z0-9_\-/]*$/.test(t) && !isValueToken(t));

export const parsePdfLines = (lines: string[], leaveTypes: LeaveTypeRef[]): ParsedFile => {
  // Header: the first line naming at least one leave type.
  let headerIdx = -1;
  let leaveColumns: LeaveTypeRef[] = [];
  for (let i = 0; i < lines.length && headerIdx === -1; i++) {
    const lower = lines[i].toLowerCase();
    const found = leaveTypes
      .map((lt) => {
        let at = lower.indexOf(lt.name.toLowerCase());
        if (at === -1) {
          const short = lt.name.toLowerCase().replace(/\s*leaves?$/, "");
          if (short) {
            const m = new RegExp(`\\b${short.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).exec(lower);
            at = m ? m.index : -1;
          }
        }
        return { lt, at };
      })
      .filter((x) => x.at >= 0)
      .sort((a, b) => a.at - b.at);
    if (found.length) {
      headerIdx = i;
      leaveColumns = found.map((x) => x.lt);
    }
  }
  if (headerIdx === -1) {
    throw new ServiceError(
      `No leave columns found in the PDF. The header must name your leave types: ${leaveTypes.map((l) => l.name).join(", ")}.`
    );
  }

  const k = leaveColumns.length;
  const rows: ParsedRow[] = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const tokens = lines[i].split(" ");
    // A data line starts with a person (an optional row number first).
    let start = 0;
    if (/^\d+\.?$/.test(tokens[0]) && tokens.length > 1 && isIdentifierToken(tokens[1])) start = 1;
    const emailIdx = tokens.findIndex((t) => EMAIL_RE.test(t));
    if (!isIdentifierToken(tokens[start]) && emailIdx === -1) continue; // titles, notes, page footers

    let trailing = 0;
    while (trailing < tokens.length && isValueToken(tokens[tokens.length - 1 - trailing])) trailing++;
    const values = new Map<number, string>();
    const base: ParsedRow = {
      row: i + 1,
      employeeId: isIdentifierToken(tokens[start]) && !EMAIL_RE.test(tokens[start]) ? tokens[start] : null,
      email: emailIdx >= 0 ? tokens[emailIdx] : null,
      values,
    };
    if (trailing < k) {
      rows.push({ ...base, error: `Needs a number (or "-") for each leave column: ${leaveColumns.map((l) => l.name).join(", ")}` });
      continue;
    }
    const vals = tokens.slice(tokens.length - k);
    leaveColumns.forEach((lt, j) => values.set(lt.id, vals[j] === "-" ? "" : vals[j]));
    rows.push(base);
  }
  return { format: "pdf", leaveColumns, unknownColumns: [], rows };
};

/**
 * The template PDF: a title, a note, then one text line per person with the
 * cells side by side — the layout parsePdfLines reads back. Blank leave
 * cells are printed as "-" (unchanged).
 */
export const renderLeavePdf = (title: string, note: string, header: string[], rows: string[][]): Promise<Buffer> =>
  new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 36 });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.font("Helvetica-Bold").fontSize(14).text(title);
    doc.font("Helvetica").fontSize(8).fillColor("#555").text(note).moveDown(0.6).fillColor("#000");

    const leaveCols = Math.max(header.length - 3, 1);
    const widths = [80, 150, 220, ...Array(leaveCols).fill(Math.max(60, Math.floor(300 / leaveCols)))];
    const drawRow = (cells: string[], bold = false) => {
      if (doc.y > doc.page.height - doc.page.margins.bottom - 20) doc.addPage();
      const y = doc.y;
      let x = doc.page.margins.left;
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(9);
      cells.forEach((c, i) => {
        doc.text(c || (i >= 3 ? "-" : ""), x, y, { width: widths[i] - 6, lineBreak: false });
        x += widths[i];
      });
      doc.x = doc.page.margins.left;
      doc.y = y + 16;
    };
    drawRow(header, true);
    rows.forEach((r) => drawRow(r));
    doc.end();
  });

/** Reads an uploaded CSV / Excel / PDF file into rows. */
export const parseLeaveFile = async (
  file: { originalname?: string; buffer?: Buffer; size?: number } | undefined,
  leaveTypes: LeaveTypeRef[]
): Promise<ParsedFile> => {
  if (!file || !file.buffer || !file.size) throw new ServiceError("Please upload a CSV, Excel or PDF file");
  const format = extOf(file.originalname || "");
  if (!format) throw new ServiceError("Only .csv, .xlsx or .pdf files are allowed");
  if (leaveTypes.length === 0) throw new ServiceError("This company has no leave types set up yet");

  const parsed =
    format === "pdf" ? parsePdfLines(await pdfLines(file.buffer), leaveTypes) : parseGrid(readGrid(file.buffer, format), leaveTypes, format);

  if (parsed.rows.length === 0) throw new ServiceError("The file has no employee rows under the header");
  if (parsed.rows.length > BULK_LEAVE_MAX_ROWS) {
    throw new ServiceError(`The file has ${parsed.rows.length} rows — the maximum is ${BULK_LEAVE_MAX_ROWS}. Split it into smaller files.`);
  }
  return parsed;
};
