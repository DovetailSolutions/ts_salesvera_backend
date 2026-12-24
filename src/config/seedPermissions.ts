import { Permission } from "../app/model/permission";
import { User, UserPermission, sequelize } from "./dbConnection";
import { Op } from "sequelize";

// ============================================================
// Permission Seeder
// Seeds all module+action combinations into the `permissions` table.
// Uses findOrCreate so it's SAFE to run on every server start.
// Add new modules/actions here as the app grows.
// ============================================================

export const PERMISSION_SEEDS = [
  // ── Attendance ──────────────────────────────────────────
  { module: "attendance", action: "view",   description: "View attendance records" },
  { module: "attendance", action: "create", description: "Mark / create attendance" },
  { module: "attendance", action: "update", description: "Edit attendance records" },
  { module: "attendance", action: "delete", description: "Delete attendance records" },

  // ── Expense ─────────────────────────────────────────────
  { module: "expense", action: "view",    description: "View expense reports" },
  { module: "expense", action: "create",  description: "Submit expense reports" },
  { module: "expense", action: "update",  description: "Edit expense reports" },
  { module: "expense", action: "approve", description: "Approve expense reports" },
  { module: "expense", action: "reject",  description: "Reject expense reports" },

  // ── Leave ────────────────────────────────────────────────
  { module: "leave", action: "view",    description: "View leave requests" },
  { module: "leave", action: "apply",   description: "Apply for leave" },
  { module: "leave", action: "approve", description: "Approve leave requests" },
  { module: "leave", action: "reject",  description: "Reject leave requests" },
  { module: "leave", action: "delete",  description: "Delete leave requests" },
  // FIX: added leave:manage for admin-level policy CRUD (add/view company leave types)
  { module: "leave", action: "manage",  description: "Manage company leave policies (types, rules)" },

  // ── Meeting ──────────────────────────────────────────────
  { module: "meeting", action: "view",     description: "View meetings" },
  { module: "meeting", action: "schedule", description: "Schedule / create meetings" },
  { module: "meeting", action: "join",     description: "Join meetings" },
  { module: "meeting", action: "update",   description: "Edit meeting details" },
  { module: "meeting", action: "delete",   description: "Delete meetings" },

  // ── Chat ─────────────────────────────────────────────────
  { module: "chat", action: "read", description: "Read chat messages" },
  { module: "chat", action: "send", description: "Send chat messages" },

  // ── Reports (Tally proforma/sales — frozen feature) ──────
  { module: "report", action: "view",     description: "View reports" },
  { module: "report", action: "export",   description: "Export reports" },

  // ── Insights (attendance/leave/meeting/KPI download reports —
  // deliberately a separate module from "report" above, which is fully
  // owned by the Tally proforma/sales-report feature) ─────
  { module: "insights", action: "view", description: "View and download attendance/leave/meeting/KPI reports" },

  // ── Quotation ────────────────────────────────────────────
  { module: "quotation", action: "view",   description: "View quotations" },
  { module: "quotation", action: "create", description: "Create quotations" },
  { module: "quotation", action: "update", description: "Edit quotations" },
  { module: "quotation", action: "delete", description: "Delete quotations" },

  // ── Invoice ──────────────────────────────────────────────
  { module: "invoice", action: "view",   description: "View invoices" },
  { module: "invoice", action: "create", description: "Create invoices" },
  { module: "invoice", action: "update", description: "Edit invoices" },

  // ── Proforma Invoice ────────────────────────────────────
  // Separate module (not nested under "invoice") so it can be managed/assigned
  // independently in the permission matrix. Used when addinvoice is called
  // with status "draft" (or no status, which also defaults to draft).
  { module: "proformainvoice", action: "create", description: "Create proforma invoice (status: draft)" },
  // ── Proforma Invoice ────────────────────────────────────
{
  module: "proformainvoice",
  action: "view",
  status: "draft",
  description: "View proforma invoices (status: draft)",
},

{
  module: "proformainvoice",
  action: "update",
  status: "draft",
  description: "Edit proforma invoices (status: draft)",
},
{
  module: "proformainvoice",
  action: "delete",
  status: "draft",
  description: "Delete proforma invoices (status: draft)",
},
  // ── Task ─────────────────────────────────────────────────
  { module: "task", action: "create", description: "Create tasks" },
  { module: "task", action: "view",   description: "View task list and task details" },
  { module: "task", action: "update", description: "Update tasks" },
  { module: "task", action: "delete", description: "Delete tasks" },

  // ── Notification ─────────────────────────────────────────
  { module: "notification", action: "view",      description: "View notifications and unread count" },
  { module: "notification", action: "mark_read", description: "Mark notifications as read (single or all)" },
  { module: "notification", action: "delete",    description: "Delete notifications (single or all)" },

  // ── Profile ──────────────────────────────────────────────
  { module: "profile", action: "view",   description: "View own profile" },

  // ── Attendance Security (photo capture, device binding, punch-out
  // geofencing — see modules/attendanceSecurity) ───────────
  { module: "attendance-security", action: "view", description: "View attendance security settings, device requests, and audit log" },
  { module: "attendance-security", action: "update", description: "Update per-user or bulk attendance security settings" },
  { module: "attendance-security", action: "device-review", description: "Approve, reject, or revoke attendance device-change requests" },

  // ── Announcement ─────────────────────────────────────────
  { module: "announcement", action: "create", description: "Create and send announcements to team members below you in the hierarchy" },
  { module: "announcement", action: "view",   description: "View sent and received announcements" },
  { module: "announcement", action: "cancel", description: "Cancel a draft/scheduled announcement before delivery" },

  // ── Attendance Regularization (missed punch / client visit / WFH
  // correction requests — see modules/attendanceRegularization) ─────
  { module: "attendance-regularization", action: "view", description: "View attendance regularization requests and their audit trail" },
  { module: "attendance-regularization", action: "review", description: "Approve or reject attendance regularization requests" },

  // ── Employee Profile (SalaryBox-derived additional details — job title,
  // addresses, government IDs, emergency contact, education, etc. — see
  // modules/employeeProfile). Editing your OWN record needs no permission
  // (self-service, same as attendance-regularization's /my routes); these
  // gate viewing/editing SOMEONE ELSE's record. ─────
  { module: "employee-profile", action: "view",   description: "View another team member's additional employee details" },
  { module: "employee-profile", action: "update", description: "Edit another team member's additional employee details" },

  // ── Bank Account (per-employee bank accounts — see
  // modules/employeeProfile). Kept separate from employee-profile so a
  // company can grant profile access without exposing bank data. ─────
  { module: "bank-account", action: "view",   description: "View another team member's bank accounts (masked)" },
  { module: "bank-account", action: "manage", description: "Add, edit, deactivate, or reveal another team member's bank accounts" },

  // ── Sale Person (manager managing their own team roster) — previously
  // role-gated only (every manager could always do this, unconditionally,
  // with no way for admin to revoke it per manager). "view" covers both
  // listing the team and viewing one member's details — they are the same
  // underlying endpoint (GET /admin/mysaleperson), not two separate
  // features. Admin/super_admin/user are never gated by this — see
  // authorizeManagerSalePersonAction in app/controller/admin.ts.
  { module: "employee", action: "create",      description: "Register a new Sale Person account reporting to this Manager" },
  { module: "employee", action: "bulk_create", description: "Register multiple Sale Persons at once via CSV upload" },
  { module: "employee", action: "view",        description: "View the list and details of Sale Persons reporting to this Manager" },

  // ── Tally Integration — saving the Tally company GUID/name/start date on
  // the profile (PATCH /admin/updateProfile) and pushing data from Tally
  // (POST /admin/bulk/*). Deliberately NOT in any default template: Tally
  // writes accounting data, so it is an explicit grant. Existing Tally users
  // were backfilled by migration 0053. Also requires the tenant's Tally
  // add-on for the sync endpoints (plan gate). ─────
  { module: "tally", action: "connect", description: "Connect Tally (save the Tally company GUID) and sync data from Tally" },

  // ── Leads (Basic CRM, modules/lead) — existing users were backfilled by
  // migration 0065. An employee also needs the Leads Access switch
  // (users."leadsEnabled"); move / export stay admin + manager only. ─────
  { module: "lead", action: "view",   description: "View leads and the lead dashboard" },
  { module: "lead", action: "create", description: "Add new leads" },
  { module: "lead", action: "update", description: "Edit leads, change their status and create a sales order from a lead" },
  { module: "lead", action: "move",   description: "Move a lead to another owner (admin and manager only)" },
  { module: "lead", action: "export", description: "Export leads to Excel (admin and manager only)" },

  // ── Sales Target (modules/salesTarget) — backfilled by migration 0068:
  // owners/admins all four, managers all four for their own team (0076),
  // employees view (own target, app and web). ─────
  { module: "sales-target", action: "view",   description: "View sales targets and achievement (employees: only their own)" },
  { module: "sales-target", action: "create", description: "Create and assign sales targets (managers: only to their own team)" },
  { module: "sales-target", action: "update", description: "Edit or cancel sales targets (managers: only targets they created)" },
  { module: "sales-target", action: "export", description: "Export sales target reports to Excel" },
  { module: "sales-target", action: "bulk_assign", description: "Assign targets to many people at once (bulk / spreadsheet)" },
  { module: "incentive", action: "view", description: "See incentive statements (employees: only their own; managers: their team)" },
  { module: "incentive", action: "view_team", description: "See the incentive amounts of people in your team (managers) or company (admins)" },
  { module: "incentive", action: "manage", description: "Create and publish incentive rules and one-day challenges" },

  // ── Document Collection (modules/document) — brochures, price lists,
  // catalogs, policies. Existing users are granted these once by
  // backfillDocumentPermissions below: owners/admins/managers all four,
  // employees view only. ─────
  { module: "document", action: "view",   description: "Browse, preview, download and share company documents and brochures" },
  { module: "document", action: "create", description: "Upload new company documents and brochures (admin and manager)" },
  { module: "document", action: "update", description: "Edit, replace or activate/deactivate company documents (managers: only ones they uploaded)" },
  { module: "document", action: "delete", description: "Delete company documents (managers: only ones they uploaded)" },
];

export const seedPermissions = async (): Promise<void> => {
  console.log("🌱 Seeding permissions table...");
  let created = 0;
  let existing = 0;

  for (const seed of PERMISSION_SEEDS) {
    const [, wasCreated] = await Permission.findOrCreate({
      where: { module: seed.module, action: seed.action },
      defaults: { module: seed.module, action: seed.action, description: seed.description },
    });
    wasCreated ? created++ : existing++;
  }

  console.log(
    `✅ Permissions seeded: ${created} new, ${existing} already existed (total=${PERMISSION_SEEDS.length})`
  );
};

// ============================================================
// One-time backfill: "employee" create/bulk_create/view used to be pure
// role gates (every manager could always do these, unconditionally — see
// the former roleCapabilityCatalog.ts entries). Now that
// authorizeManagerSalePersonAction actually checks these permissions,
// every EXISTING manager needs them granted here so nobody loses access
// they already had on deploy — only NEW managers created after this ships
// start with a clean slate an admin can configure via Manager
// Capabilities.
//
// Also backfills every existing admin/super_admin/user account — their OWN
// create/bulk_create/view access was never gated by this permission (see
// authorizeManagerSalePersonAction — it only ever checks role==="manager"),
// but the permission-assign endpoint refuses to let anyone delegate a
// permission they don't hold themselves, so without this an admin could
// never grant/revoke these for a manager via Manager Capabilities at all.
//
// Runs at most ONCE per installation, tracked via "permission_backfills"
// (not "on every boot" — unlike this file's idempotent-by-construction
// PERMISSION_SEEDS loop above, this is a one-time DATA migration, not a
// standing invariant. If it re-ran on every boot it would silently UNDO
// any admin's later, deliberate revoke of these permissions the next time
// the server restarts — the exact opposite of making them revocable).
// ============================================================
// Deliberately NOT renamed to match the "employee" module rename below —
// this is a historical, already-run idempotency marker (see comment above).
// Changing its value would make the one-time backfill run a second time on
// every installation that already ran it, silently re-granting these
// permissions to any manager an admin had since deliberately revoked them
// from — exactly the bug this key exists to prevent.
const BACKFILL_KEY = "sale-person-v1";

export const backfillManagerSalePersonPermissions = async (): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "permission_backfills" (
      "key" VARCHAR(100) PRIMARY KEY,
      "ranAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const [alreadyRan] = await sequelize.query(
    `SELECT 1 FROM "permission_backfills" WHERE "key" = :key`,
    { replacements: { key: BACKFILL_KEY } }
  );
  if ((alreadyRan as any[]).length > 0) return;

  const perms = await Permission.findAll({ where: { module: "employee" } });
  if (perms.length === 0) return;

  const users = await User.findAll({
    where: { role: { [Op.in]: ["manager", "admin", "super_admin", "user"] } },
    attributes: ["id"],
  });
  if (users.length === 0) return;

  const userIds = users.map((u: any) => u.id);
  const permIds = perms.map((p: any) => p.id);

  const existing = await UserPermission.findAll({
    where: { userId: { [Op.in]: userIds }, permissionId: { [Op.in]: permIds } },
    attributes: ["userId", "permissionId"],
  });
  const existingKeys = new Set((existing as any[]).map((r) => `${r.userId}:${r.permissionId}`));

  // grantedBy is NOT NULL at the DB level despite the model's allowNull:
  // true (schema drift) — self-referential (each user "grants it to
  // themselves") is a reasonable audit value for a system backfill; it's
  // never read by enforcement (loadUserPermissionsFromDB doesn't select
  // it), only shown in permission-management UI history.
  const rows: any[] = [];
  for (const userId of userIds) {
    for (const permId of permIds) {
      if (!existingKeys.has(`${userId}:${permId}`)) {
        rows.push({ userId, permissionId: permId, companyId: null, grantedBy: userId });
      }
    }
  }

  if (rows.length > 0) {
    await UserPermission.bulkCreate(rows);
  }

  await sequelize.query(
    `INSERT INTO "permission_backfills" ("key") VALUES (:key) ON CONFLICT DO NOTHING`,
    { replacements: { key: BACKFILL_KEY } }
  );

  console.log(
    `✅ Sale Person permissions backfilled (one-time): ${rows.length} grant(s) added for ${userIds.length} existing manager/admin/super_admin/user account(s)`
  );
};

// ============================================================
// One-time backfill for the Document Collection module: every EXISTING
// owner/admin/manager gets document:view/create/update/delete and every
// existing employee gets document:view, so the feature works on deploy
// without anyone hand-granting it. New users get the same through
// PERMISSION_TEMPLATES. Tracked in "permission_backfills" like
// backfillManagerSalePersonPermissions above, so an admin's later revoke is
// never undone by a restart. Do not change DOCUMENTS_BACKFILL_KEY.
// ============================================================
const DOCUMENTS_BACKFILL_KEY = "documents-v1";

export const DOCUMENT_BACKFILL_GRANTS: Record<string, string[]> = {
  user: ["view", "create", "update", "delete"],
  admin: ["view", "create", "update", "delete"],
  manager: ["view", "create", "update", "delete"],
  employee: ["view"],
};

export const backfillDocumentPermissions = async (): Promise<void> => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS "permission_backfills" (
      "key" VARCHAR(100) PRIMARY KEY,
      "ranAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const [alreadyRan] = await sequelize.query(
    `SELECT 1 FROM "permission_backfills" WHERE "key" = :key`,
    { replacements: { key: DOCUMENTS_BACKFILL_KEY } }
  );
  if ((alreadyRan as any[]).length > 0) return;

  const perms = await Permission.findAll({ where: { module: "document" } });
  if (perms.length === 0) return;
  const permIdByAction = new Map<string, number>((perms as any[]).map((p) => [p.action, p.id]));

  const users = await User.findAll({
    where: { role: { [Op.in]: Object.keys(DOCUMENT_BACKFILL_GRANTS) } },
    attributes: ["id", "role"],
  });

  const userIds = (users as any[]).map((u) => u.id);
  const existing = userIds.length
    ? await UserPermission.findAll({
        where: { userId: { [Op.in]: userIds }, permissionId: { [Op.in]: Array.from(permIdByAction.values()) } },
        attributes: ["userId", "permissionId"],
      })
    : [];
  const existingKeys = new Set((existing as any[]).map((r) => `${r.userId}:${r.permissionId}`));

  const rows: any[] = [];
  for (const u of users as any[]) {
    for (const action of DOCUMENT_BACKFILL_GRANTS[u.role] ?? []) {
      const permId = permIdByAction.get(action);
      if (permId && !existingKeys.has(`${u.id}:${permId}`)) {
        rows.push({ userId: u.id, permissionId: permId, companyId: null, grantedBy: u.id });
      }
    }
  }

  // Chunked so a large installation does not build one enormous INSERT.
  for (let i = 0; i < rows.length; i += 1000) {
    await UserPermission.bulkCreate(rows.slice(i, i + 1000));
  }

  await sequelize.query(
    `INSERT INTO "permission_backfills" ("key") VALUES (:key) ON CONFLICT DO NOTHING`,
    { replacements: { key: DOCUMENTS_BACKFILL_KEY } }
  );

  console.log(`✅ Document permissions backfilled (one-time): ${rows.length} grant(s) for ${userIds.length} existing account(s)`);
};
