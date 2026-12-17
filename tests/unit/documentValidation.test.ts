// Unit tests for the Document Collection input rules (no database, no server).
// Run: npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_UPLOAD_MIME_TYPES, MAX_FILE_MB, assertFileSize, assertOnlyEditableFields, canChangeDocument, canManageDocuments,
  contentDisposition, fileExtension, parseBoolean, parseCategory, parseDescription, parseDocumentId, parseListFilters,
  parseTitle, resolveFileMimeType,
} from "../../src/modules/document/document.validation";
import { DOCUMENT_BACKFILL_GRANTS } from "../../src/config/seedPermissions";
import { PERMISSION_TEMPLATES } from "../../src/config/permissionTemplates";

const throwsStatus = (fn: () => unknown, status: number, re?: RegExp) =>
  assert.throws(fn, (e: any) => {
    assert.equal(e.name, "ServiceError");
    assert.equal(e.status, status);
    if (re) assert.match(e.message, re);
    return true;
  });

test("category: labels and keys normalise; unknown values are refused", () => {
  assert.equal(parseCategory("Brochure"), "brochure");
  assert.equal(parseCategory("Price List"), "price_list");
  assert.equal(parseCategory("price-list"), "price_list");
  assert.equal(parseCategory("CATALOG"), "catalog");
  assert.equal(parseCategory("presentation"), "presentation");
  assert.equal(parseCategory(undefined, false), undefined);
  throwsStatus(() => parseCategory(undefined), 400, /Category is required/);
  throwsStatus(() => parseCategory("invoice"), 400, /Category must be one of/);
});

test("title: trimmed, required, length-capped", () => {
  assert.equal(parseTitle("  Summer   brochure "), "Summer brochure");
  assert.equal(parseTitle(undefined, false), undefined);
  throwsStatus(() => parseTitle("   "), 400, /Title is required/);
  throwsStatus(() => parseTitle(undefined), 400, /Title is required/);
  throwsStatus(() => parseTitle("x".repeat(201)), 400, /200 characters/);
});

test("description: optional, blank clears it, length-capped", () => {
  assert.equal(parseDescription(undefined), undefined);
  assert.equal(parseDescription(null), null);
  assert.equal(parseDescription("   "), null);
  assert.equal(parseDescription(" For dealers "), "For dealers");
  throwsStatus(() => parseDescription("x".repeat(2001)), 400);
});

test("file type: decided by extension, client MIME must be allowed or generic", () => {
  assert.equal(fileExtension("Price List.v2.PDF"), "pdf");
  assert.equal(fileExtension("noext"), "");
  assert.equal(resolveFileMimeType("a.pdf", "application/pdf"), "application/pdf");
  assert.equal(resolveFileMimeType("a.docx", "application/octet-stream"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(resolveFileMimeType("a.JPG", "image/jpeg"), "image/jpeg");
  assert.equal(resolveFileMimeType("a.csv", "text/csv"), "text/csv");
  assert.equal(resolveFileMimeType("a.pptx", ""), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  throwsStatus(() => resolveFileMimeType("run.exe", "application/octet-stream"), 400, /Only PDF/);
  throwsStatus(() => resolveFileMimeType("a.pdf", "application/x-msdownload"), 400);
  throwsStatus(() => resolveFileMimeType("a.svg", "image/svg+xml"), 400);
  assert.ok(ALLOWED_UPLOAD_MIME_TYPES.includes("application/pdf"));
  assert.ok(!ALLOWED_UPLOAD_MIME_TYPES.includes("image/svg+xml"));
});

test("file size: 1 byte to 25 MB", () => {
  assert.equal(assertFileSize(1024), 1024);
  assert.equal(assertFileSize(MAX_FILE_MB * 1024 * 1024), MAX_FILE_MB * 1024 * 1024);
  throwsStatus(() => assertFileSize(0), 400, /empty/);
  throwsStatus(() => assertFileSize(MAX_FILE_MB * 1024 * 1024 + 1), 400, /25 MB/);
});

test("booleans from multipart strings", () => {
  assert.equal(parseBoolean("true", "x"), true);
  assert.equal(parseBoolean("0", "x"), false);
  assert.equal(parseBoolean(false, "x"), false);
  assert.equal(parseBoolean(undefined, "x"), undefined);
  assert.equal(parseBoolean("", "x"), undefined);
  throwsStatus(() => parseBoolean("maybe", "isActive"), 400, /isActive/);
});

test("ids and list filters", () => {
  assert.equal(parseDocumentId("12"), 12);
  throwsStatus(() => parseDocumentId("abc"), 404);
  throwsStatus(() => parseDocumentId("-1"), 404);

  const f = parseListFilters({ category: "Price List", search: "  summer ", activeOnly: "false", page: "2", limit: "500" }, false);
  assert.deepEqual(f, { category: "price_list", search: "summer", activeOnly: false, page: 2, limit: 200 });
  // Employees always get active-only, whatever they ask for.
  assert.equal(parseListFilters({ activeOnly: "false" }, true).activeOnly, true);
  assert.equal(parseListFilters({ category: "all" }, false).category, undefined);
  throwsStatus(() => parseListFilters({ category: "nope" }, false), 400);
});

test("PATCH accepts only editable fields", () => {
  assertOnlyEditableFields({ title: "x", isActive: false, category: "policy", description: "", notify: "true" });
  throwsStatus(() => assertOnlyEditableFields({ fileKey: "x" }), 400, /fileKey/);
  throwsStatus(() => assertOnlyEditableFields({ uploadedBy: 3 }), 400);
});

test("roles: employees never manage; managers only their own uploads", () => {
  assert.equal(canManageDocuments("employee"), false);
  assert.equal(canManageDocuments("manager"), true);
  assert.equal(canManageDocuments("admin"), true);
  assert.equal(canManageDocuments("user"), true);
  assert.equal(canChangeDocument({ userId: 5, role: "employee" }, { uploadedBy: 5 }), false);
  assert.equal(canChangeDocument({ userId: 5, role: "manager" }, { uploadedBy: 5 }), true);
  assert.equal(canChangeDocument({ userId: 5, role: "manager" }, { uploadedBy: 6 }), false);
  assert.equal(canChangeDocument({ userId: 5, role: "admin" }, { uploadedBy: 6 }), true);
  assert.equal(canChangeDocument({ userId: 5, role: "admin" }, { uploadedBy: null }), true);
});

test("Content-Disposition: attachment by default, safe and UTF-8 encoded", () => {
  assert.equal(contentDisposition("price.pdf"), `attachment; filename="price.pdf"; filename*=UTF-8''price.pdf`);
  assert.match(contentDisposition("a.pdf", true), /^inline;/);
  const h = contentDisposition('bad"\r\nname₹.pdf');
  assert.ok(!/[\r\n]/.test(h));
  assert.match(h, /filename="bad___name_\.pdf"/);
  assert.match(h, /filename\*=UTF-8''bad___name%E2%82%B9\.pdf/);
});

test("permissions: templates and one-time backfill grant the right actions", () => {
  const actions = (role: string) => PERMISSION_TEMPLATES[role].filter(([m]) => m === "document").map(([, a]) => a).sort();
  assert.deepEqual(actions("admin"), ["create", "delete", "update", "view"]);
  assert.deepEqual(actions("user"), ["create", "delete", "update", "view"]);
  assert.deepEqual(actions("manager"), ["create", "delete", "update", "view"]);
  assert.deepEqual(actions("employee"), ["view"]);
  assert.deepEqual(DOCUMENT_BACKFILL_GRANTS.employee, ["view"]);
  assert.deepEqual([...DOCUMENT_BACKFILL_GRANTS.manager].sort(), ["create", "delete", "update", "view"]);
});
