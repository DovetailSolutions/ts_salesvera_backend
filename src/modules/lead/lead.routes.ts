import { Router, Request, Response, NextFunction } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission } from "../../config/checkPermission";
import { requireTrustedDevice } from "../attendanceSecurity/deviceGate";
import { ServiceError } from "../shared/serviceError";
import * as LeadService from "./lead.service";

// ============================================================
// Leads (Basic CRM) — mounted on BOTH /api (mobile) and /admin (web) in
// server.ts, same paths and rules on each:
//
//   GET    /leads/access                     can I use Leads? (menu switch for the app)
//   GET    /leads/options/owners             people a lead can be given to
//   GET    /leads/options/customers?search=  clients of my company
//   GET    /leads/options/products?search=   inventory items of my company
//   GET    /leads/mine                       my own leads
//   GET    /leads                            admin: all · manager: team · employee: own
//   GET    /leads/dashboard                  ?from&to&owner&source[&scope=mine]
//   GET    /leads/dashboard/export           dashboard as Excel (admin / manager), dashboard filters
//   GET    /leads/options/dashboard-owners   everyone in my scope who owns a lead (dashboard filter)
//   GET    /leads/export                     Excel (admin / manager), list filters
//   POST   /leads                            create
//   GET    /leads/:id                        details + products + history
//   PATCH  /leads/:id                        edit products / notes / follow-up / source
//   POST   /leads/:id/status                 { status } — any, until the lead has its order
//   POST   /leads/:id/move                   { ownerId } — admin / manager
//   GET    /leads/:id/sales-order            the lead's sale order (any status), read-only
//   GET    /leads/:id/sales-order/prefill    sale order form pre-fill
//   POST   /leads/:id/sales-order            create the sale order → lead Won
//   GET    /leads/modules/employees          admin: employees + Leads switch
//   POST   /leads/modules/bulk               admin: { userIds, enabled }
//   GET    /employees/:id/modules            admin: one employee's module switches
//   PATCH  /employees/:id/modules            admin: { leads: true|false }
//
// Every Leads API (except /leads/access and the admin module switches) first
// passes requireLeadsAccess: an employee without Leads enabled gets 403.
// Then the caller's own permission is checked: lead:view / create / update /
// move / export (Roles & Permissions).
// ============================================================
const router = Router();

const callerOf = (req: Request): LeadService.Caller => {
  const u = req.userData as JwtPayload;
  return {
    userId: Number(u.userId),
    role: String(u.role),
    companyId: (u as any).companyId ? Number((u as any).companyId) : null,
    channel: (u as any).ch ?? null,
  };
};

const send = (res: Response, status: number, message: string, data: any = {}) =>
  res.status(status).json({ success: status < 400, code: status, message, data });

const fail = (res: Response, error: unknown) => {
  if (error instanceof ServiceError) return send(res, error.status || 400, error.message, error.meta ?? {});
  console.error("leads:", error);
  return send(res, 500, "Something went wrong. Please try again.");
};

type Handler = (req: Request, res: Response) => Promise<any>;
const handle = (fn: Handler) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (error) {
    fail(res, error);
  }
};

const requireLeadsAccess = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await LeadService.assertLeadsAccess(callerOf(req));
    next();
  } catch (error) {
    fail(res, error);
  }
};

const gate = (action: "view" | "create" | "update" | "move" | "export") =>
  [tokenCheck, requireLeadsAccess, checkPermission("lead", action)];
const salesDevice = requireTrustedDevice("access sale orders and invoices");

// ── Access & module switches ─────────────────────────────────────────────
router.get("/leads/access", tokenCheck, handle(async (req, res) => send(res, 200, "Leads access", await LeadService.getMyAccess(callerOf(req)))));

router.get("/leads/modules/employees", tokenCheck, handle(async (req, res) =>
  send(res, 200, "Employees and their Leads access", await LeadService.listModuleEmployees(callerOf(req), req.query))));

router.post("/leads/modules/bulk", tokenCheck, handle(async (req, res) => {
  const r = await LeadService.setLeadsAccess(callerOf(req), req.body?.userIds, req.body?.enabled);
  send(res, 200, r.enabled ? `Leads enabled for ${r.updated} employee(s)` : `Leads disabled for ${r.updated} employee(s)`, r);
}));

router.get("/employees/:id/modules", tokenCheck, handle(async (req, res) =>
  send(res, 200, "Employee modules", await LeadService.getEmployeeModules(callerOf(req), req.params.id))));

router.patch("/employees/:id/modules", tokenCheck, handle(async (req, res) => {
  const enabled = req.body?.leads ?? req.body?.modules?.leads ?? req.body?.leadsEnabled;
  const r = await LeadService.setLeadsAccess(callerOf(req), [req.params.id], enabled);
  send(res, 200, r.enabled ? "Leads enabled" : "Leads disabled", { userId: Number(req.params.id), modules: { leads: r.enabled }, updated: r.updated });
}));

// ── Lookups ──────────────────────────────────────────────────────────────
router.get("/leads/options/owners", ...gate("view"), handle(async (req, res) => send(res, 200, "Eligible owners", await LeadService.getEligibleOwners(callerOf(req)))));
router.get("/leads/options/customers", ...gate("view"), handle(async (req, res) => send(res, 200, "Customers", await LeadService.searchCustomers(callerOf(req), req.query))));
router.get("/leads/options/dashboard-owners", ...gate("view"), handle(async (req, res) => send(res, 200, "Dashboard owners", await LeadService.getDashboardOwners(callerOf(req)))));
router.get("/leads/options/products", ...gate("view"), handle(async (req, res) => send(res, 200, "Products", await LeadService.searchProducts(callerOf(req), req.query))));

// ── Lists, dashboard, export ─────────────────────────────────────────────
router.get("/leads/mine", ...gate("view"), handle(async (req, res) => send(res, 200, "My leads", await LeadService.listLeads(callerOf(req), req.query, true))));

router.get("/leads/dashboard", ...gate("view"), handle(async (req, res) =>
  send(res, 200, "Lead dashboard", await LeadService.getDashboard(callerOf(req), req.query, String(req.query.scope ?? "") === "mine"))));

router.get("/leads/dashboard/export", ...gate("export"), handle(async (req, res) => {
  const { buffer, fileName } = await LeadService.exportDashboard(callerOf(req), req.query);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
  res.status(200).send(buffer);
}));

router.get("/leads/export", ...gate("export"), handle(async (req, res) => {
  const { buffer, fileName } = await LeadService.exportLeads(callerOf(req), req.query);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
  res.status(200).send(buffer);
}));

router.get("/leads", ...gate("view"), handle(async (req, res) => send(res, 200, "Leads", await LeadService.listLeads(callerOf(req), req.query))));

router.post("/leads", ...gate("create"), handle(async (req, res) => {
  const r = await LeadService.createLead(callerOf(req), req.body);
  send(res, r.created ? 201 : 200, r.created ? "Lead created" : "Lead already created", r.lead);
}));

// ── One lead ─────────────────────────────────────────────────────────────
router.get("/leads/:id", ...gate("view"), handle(async (req, res) => send(res, 200, "Lead details", await LeadService.getLeadDetails(callerOf(req), Number(req.params.id)))));

router.patch("/leads/:id", ...gate("update"), handle(async (req, res) =>
  send(res, 200, "Lead updated", await LeadService.updateLead(callerOf(req), Number(req.params.id), req.body ?? {}))));

router.post("/leads/:id/status", ...gate("update"), handle(async (req, res) =>
  send(res, 200, "Lead status updated", await LeadService.changeStatus(callerOf(req), Number(req.params.id), req.body ?? {}))));

router.post("/leads/:id/move", ...gate("move"), handle(async (req, res) =>
  send(res, 200, "Lead moved", await LeadService.moveLead(callerOf(req), Number(req.params.id), req.body ?? {}))));

router.get("/leads/:id/sales-order", ...gate("view"), checkPermission("quotation", "view"), handle(async (req, res) =>
  send(res, 200, "Lead sales order", await LeadService.getLeadSalesOrder(callerOf(req), Number(req.params.id)))));

router.get("/leads/:id/sales-order/prefill", ...gate("update"), handle(async (req, res) =>
  send(res, 200, "Sales order pre-fill", await LeadService.getSalesOrderPrefill(callerOf(req), Number(req.params.id)))));

// Same gates as creating any sale order: quotation:create and, in the app, a trusted device.
router.post("/leads/:id/sales-order", ...gate("update"), checkPermission("quotation", "create"), salesDevice, handle(async (req, res) => {
  const r = await LeadService.createSalesOrderFromLead(callerOf(req), Number(req.params.id), req.body ?? {});
  send(res, 201, "Sales order created — lead marked Won", r);
}));

export default router;
