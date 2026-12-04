// Unit tests for the bulk leave-balance file reader (no database, no server).
// Run: npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { parseLeaveFile, renderLeavePdf, matchLeaveHeader, LeaveTypeRef } from "../../src/modules/leave/leaveBulk.parse";

const TYPES: LeaveTypeRef[] = [
  { id: 1, name: "Casual Leave", code: "CL" },
  { id: 2, name: "Paid Leave", code: "PL" },
  { id: 3, name: "Sick Leave", code: "SL" },
];

const csv = (text: string, name = "leaves.csv") => ({ originalname: name, buffer: Buffer.from(text, "utf8"), size: text.length });
const vals = (row: any) => Object.fromEntries([...row.values].map(([k, v]: [number, string]) => [k, v]));

const rejects = async (p: Promise<unknown>, re: RegExp) => {
  await assert.rejects(p, (e: any) => {
    assert.match(String(e.message), re);
    return true;
  });
};

test("header matching: full name, code, short name, case and spaces", () => {
  assert.equal(matchLeaveHeader("Sick Leave", TYPES)?.id, 3);
  assert.equal(matchLeaveHeader("sick", TYPES)?.id, 3);
  assert.equal(matchLeaveHeader("  PAID LEAVES ", TYPES)?.id, 2);
  assert.equal(matchLeaveHeader("CL", TYPES)?.id, 1);
  assert.equal(matchLeaveHeader("Department", TYPES), null);
  assert.equal(matchLeaveHeader("", TYPES), null);
});

test("header matching: initials work even when the real code is different", () => {
  const real: LeaveTypeRef[] = [
    { id: 5, name: "Casual Leave", code: "CL--OLS" },
    { id: 7, name: "Paid Leave", code: "PL-UQOG" },
    { id: 6, name: "Sick Leave", code: "SL-SH_Y" },
  ];
  assert.equal(matchLeaveHeader("PL", real)?.id, 7);
  assert.equal(matchLeaveHeader("sl", real)?.id, 6);
  assert.equal(matchLeaveHeader("PL-UQOG", real)?.id, 7);
  // Two types with the same initials: ambiguous, so no match by initials.
  const clash: LeaveTypeRef[] = [
    { id: 1, name: "Special Leave" },
    { id: 2, name: "Sick Leave" },
  ];
  assert.equal(matchLeaveHeader("SL", clash), null);
});

test("CSV: a different count for every employee, blank = unchanged", async () => {
  const f = await parseLeaveFile(
    csv(
      "Employee ID,Employee Name,Email,Casual Leave,Paid Leave,Sick Leave\n" +
        "DVT164,Abhishek,abhi@x.com,4,10,3\n" +
        "DVT163,Kush,kush@x.com,2,,5\n" +
        "\n" +
        "EMP00045,Aman,,6,12,0\n"
    ),
    TYPES
  );
  assert.equal(f.format, "csv");
  assert.deepEqual(f.leaveColumns.map((c) => c.id), [1, 2, 3]);
  assert.equal(f.rows.length, 3, "blank line skipped");
  assert.deepEqual(vals(f.rows[0]), { 1: "4", 2: "10", 3: "3" });
  assert.deepEqual(vals(f.rows[1]), { 1: "2", 2: "", 3: "5" });
  assert.equal(f.rows[1].employeeId, "DVT163");
  assert.equal(f.rows[1].email, "kush@x.com");
  assert.equal(f.rows[2].row, 5, "row number counts the blank line, like Excel");
  assert.equal(f.rows[2].email, null);
});

test("CSV: email-only file, columns in any order, short headers, BOM", async () => {
  const f = await parseLeaveFile(csv("﻿Sick,email,PL\n3,a@x.com,7\n"), TYPES);
  assert.deepEqual(f.leaveColumns.map((c) => c.id), [3, 2]);
  assert.equal(f.rows[0].email, "a@x.com");
  assert.equal(f.rows[0].employeeId, null);
  assert.deepEqual(vals(f.rows[0]), { 3: "3", 2: "7" });
});

test("CSV: unknown columns are reported, not fatal", async () => {
  const f = await parseLeaveFile(csv("Employee ID,Department,Sick Leave\nDVT1,Sales,2\n"), TYPES);
  assert.deepEqual(f.unknownColumns, ["Department"]);
});

test("CSV: header problems are clear errors", async () => {
  await rejects(parseLeaveFile(csv("Name,Sick Leave\nA,2\n"), TYPES), /Employee ID.*Email/);
  await rejects(parseLeaveFile(csv("Employee ID,Name\nDVT1,A\n"), TYPES), /No leave columns/);
  await rejects(parseLeaveFile(csv("Employee ID,Sick Leave,Sick\nDVT1,1,2\n"), TYPES), /appears twice/);
  await rejects(parseLeaveFile(csv("Employee ID,Sick Leave\n"), TYPES), /no employee rows/);
  await rejects(parseLeaveFile(csv("\n\n"), TYPES), /empty/);
});

test("file type and size checks", async () => {
  await rejects(parseLeaveFile(undefined, TYPES), /upload/i);
  await rejects(parseLeaveFile({ originalname: "a.txt", buffer: Buffer.from("x"), size: 1 }, TYPES), /\.csv, \.xlsx or \.pdf/);
  await rejects(parseLeaveFile(csv("Employee ID,Sick\nA1,1\n"), []), /no leave types/);
  const many = "Employee ID,Sick\n" + Array.from({ length: 2001 }, (_, i) => `E${i},1`).join("\n");
  await rejects(parseLeaveFile(csv(many), TYPES), /maximum is 2000/);
});

test("Excel (.xlsx): same rules as CSV", async () => {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["Employee ID", "Email", "Casual Leave", "Paid Leave", "Sick Leave"],
    ["DVT164", "abhi@x.com", 4, 10, 3],
    ["DVT163", "", 2.5, "", 1],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, "S");
  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const f = await parseLeaveFile({ originalname: "Leaves.XLSX", buffer, size: buffer.length }, TYPES);
  assert.equal(f.format, "xlsx");
  assert.equal(f.rows.length, 2);
  assert.deepEqual(vals(f.rows[0]), { 1: "4", 2: "10", 3: "3" });
  assert.deepEqual(vals(f.rows[1]), { 1: "2.5", 2: "", 3: "1" });
});

test("broken .xlsx gives a readable error", async () => {
  await rejects(
    parseLeaveFile({ originalname: "x.xlsx", buffer: Buffer.from("not a zip"), size: 9 }, TYPES),
    /couldn't be read|empty|Employee ID/
  );
});

const pdfFile = async (header: string[], rows: string[][]) => {
  const buffer = await renderLeavePdf("Leave balances 2026", 'Write days or "-"', header, rows);
  return { originalname: "leaves.pdf", buffer, size: buffer.length };
};

test("PDF: the template PDF reads back row by row", async () => {
  const header = ["Employee ID", "Employee Name", "Email", "Casual Leave", "Paid Leave", "Sick Leave"];
  const f = await parseLeaveFile(
    await pdfFile(header, [
      ["DVT164", "Abhishek Srivastava", "abhishek.srivastava@dovetailsolutions.in", "4", "10", "3"],
      ["DVT163", "Kush Kumar", "kush@x.com", "2", "", "5"],
      ["EMP00045", "Aman", "aman@x.com", "6", "12", "0.5"],
    ]),
    TYPES
  );
  assert.equal(f.format, "pdf");
  assert.deepEqual(f.leaveColumns.map((c) => c.id), [1, 2, 3]);
  assert.equal(f.rows.length, 3, JSON.stringify(f.rows));
  assert.equal(f.rows[0].employeeId, "DVT164");
  assert.equal(f.rows[0].email, "abhishek.srivastava@dovetailsolutions.in");
  assert.deepEqual(vals(f.rows[0]), { 1: "4", 2: "10", 3: "3" });
  assert.deepEqual(vals(f.rows[1]), { 1: "2", 2: "", 3: "5" }, '"-" means unchanged');
  assert.deepEqual(vals(f.rows[2]), { 1: "6", 2: "12", 3: "0.5" });
});

test("PDF: column order comes from the header, title/notes are skipped", async () => {
  const f = await parseLeaveFile(
    await pdfFile(["Employee ID", "Employee Name", "Email", "Sick Leave", "Casual Leave"], [["DVT9", "Ravi", "ravi@x.com", "1", "7"]]),
    TYPES
  );
  assert.deepEqual(f.leaveColumns.map((c) => c.id), [3, 1]);
  assert.deepEqual(vals(f.rows[0]), { 3: "1", 1: "7" });
});

test("PDF: a line with too few numbers is a row error, not a silent skip", async () => {
  const f = await parseLeaveFile(
    await pdfFile(["Employee ID", "Employee Name", "Email", "Casual Leave", "Paid Leave"], [["DVT9", "Ravi", "ravi@x.com", "1", "abc"]]),
    TYPES
  );
  assert.equal(f.rows.length, 1);
  assert.match(f.rows[0].error || "", /Needs a number/);
});

test("PDF: a file with no leave header is rejected", async () => {
  await rejects(parseLeaveFile(await pdfFile(["Employee ID", "Name"], [["DVT1", "A"]]), TYPES), /No leave columns found in the PDF/);
  await rejects(parseLeaveFile({ originalname: "x.pdf", buffer: Buffer.from("%PDF-garbage"), size: 12 }, TYPES), /PDF couldn't be read/);
});
