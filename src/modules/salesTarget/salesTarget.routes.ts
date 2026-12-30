import { Router, Request, Response, NextFunction } from "express";
import { JwtPayload } from "jsonwebtoken";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission } from "../../config/checkPermission";
import { ServiceError } from "../shared/serviceError";
import * as Service from "./salesTarget.service";
import * as Reports from "./salesTarget.reports";
import { recalculateTarget, initSalesTargets } from "./salesTarget.ledger";
import * as Extras from "./salesTarget.extras";
import * as Incentives from "./salesTarget.incentives";

// ============================================================
// Sales Target Management — mounted on BOTH /api (mobile) and /admin (web)
// in server.ts, same paths and rules on each:
//
//   GET    /sales-targets/access              what may I do? (menus / buttons)
//   GET    /sales-targets/options/assignees   employees and teams I can assign to
//   GET    /sales-targets/mine                my own target(s), performance, history
//   GET    /sales-targets/dashboard           ?period|from&to, periodType, departmentId, branchId, managerId, employeeId, group
//   GET    /sales-targets/leaderboard         same filters + search, page, limit (ranked over everyone, then paged)
//   GET    /sales-targets/team                ?managerId (admin) — a manager's team performance
//   GET    /sales-targets/reports             ?type=employee|team|monthly|quarterly|yearly|contribution|achieved|at_risk|missed|company
//   GET    /sales-targets/export              Excel (list filters)
//   GET    /sales-targets/employees/:userId   one person's targets, orders and trend (admin / manager)
//   GET    /sales-targets                     list (?period, from, to, status, employeeId, teamId, departmentId, branchId, search, page, limit)
//   POST   /sales-targets                     create { name, periodType, period | startDate+endDate, targetAmount, targetOrderCount,
//                                                       assignmentType, employeeIds[] | teamManagerId, description }
//   GET    /sales-targets/:id                 details + live achievement
//   PATCH  /sales-targets/:id                 edit / reassign / { status: "cancelled" }
//   GET    /sales-targets/:id/history         audit trail
//   GET    /sales-targets/:id/orders          the qualifying sale orders
//   POST   /sales-targets/:id/recalculate     rebuild the contribution ledger (idempotent; needs update)
//
// v2 (migration 0077) — see docs/sales-incentives-mobile-api.md:
//   GET    /sales-targets/options/products    company inventory items for product targets
//   GET    /sales-targets/dashboard/hierarchy owner → manager → employee view
//   POST   /sales-targets/bulk/preview        validate rows (nothing saved)
//   POST   /sales-targets/bulk/commit         { idempotencyKey, mode atomic|valid_only, rows }
//   GET    /sales-targets/bulk/:batchId       stored per-row result
//   GET    /sales-targets/eligibility         who is marked for sales
//   PATCH  /sales-targets/eligibility/:userId { isSalesEligible } (admin)
//   GET    /sales-targets/:id/series          ?granularity=daily|weekly|monthly
//   GET    /incentives/mine | /incentives/rules | /incentives/rules/:id | /incentives/statement(s) | /incentives/months
//   POST   /incentives/rules[/preview] | /incentives/rules/:id/publish | /incentives/rules/:id/cancel
//   PATCH  /incentives/rules/:id (drafts)  · POST /incentives/months/:month/finalize (admin)
//
// Every route: JWT → role / company gate → permission
// (sales-target:view | create | update | export). Visibility of each row is
// enforced again in the service (company + team scope), so changing an id
// in the URL never reveals another person's or company's target.
// ============================================================
const router = Router();
initSalesTargets();

const callerOf = (req: Request): Service.Caller => {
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
  console.error("sales-targets:", error);
  return send(res, 500, "Something went wrong. Please try again.");
};

const handle = (fn: (req: Request, res: Response) => Promise<any>) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (error) {
    fail(res, error);
  }
};

const access = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await Service.assertAccess(callerOf(req));
    next();
  } catch (error) {
    fail(res, error);
  }
};

const gate = (action: "view" | "create" | "update" | "export") => [tokenCheck, access, checkPermission("sales-target", action)];
const idOf = (req: Request) => Service.parseId(req.params.id, "id");

router.get("/sales-targets/access", tokenCheck, handle(async (req, res) => send(res, 200, "Sales target access", await Service.getMyAccess(callerOf(req)))));
router.get("/sales-targets/options/assignees", ...gate("create"), handle(async (req, res) => send(res, 200, "Assignees", await Service.getAssigneeOptions(callerOf(req)))));
router.get("/sales-targets/options/filters", ...gate("view"), handle(async (req, res) => send(res, 200, "Filter options", await Service.getFilterOptions(callerOf(req)))));
router.get("/sales-targets/mine", ...gate("view"), handle(async (req, res) => send(res, 200, "My sales targets", await Service.getMine(callerOf(req), req.query))));
router.get("/sales-targets/dashboard", ...gate("view"), handle(async (req, res) => send(res, 200, "Sales target dashboard", await Reports.getDashboard(callerOf(req), req.query))));
router.get("/sales-targets/leaderboard", ...gate("view"), handle(async (req, res) => send(res, 200, "Leaderboard", await Reports.getLeaderboard(callerOf(req), req.query))));
router.get("/sales-targets/team", ...gate("view"), handle(async (req, res) => send(res, 200, "Team performance", await Reports.getTeamPerformance(callerOf(req), req.query))));
router.get("/sales-targets/reports", ...gate("view"), handle(async (req, res) => send(res, 200, "Sales target report", await Reports.getReport(callerOf(req), req.query))));
router.get("/sales-targets/export", ...gate("export"), handle(async (req, res) => {
  const { buffer, fileName } = await Reports.exportTargets(callerOf(req), req.query);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
  res.status(200).send(buffer);
}));
// v2 static routes (before /:id).
const open = [tokenCheck, access]; // incentive permissions are checked in the service (view / view_team / manage)
router.get("/sales-targets/options/products", ...gate("create"), handle(async (req, res) => send(res, 200, "Products", await Extras.productOptions(callerOf(req), req.query))));
router.get("/sales-targets/dashboard/hierarchy", ...gate("view"), handle(async (req, res) => send(res, 200, "Team hierarchy", await Extras.hierarchyDashboard(callerOf(req), req.query))));
router.post("/sales-targets/bulk/preview", ...gate("create"), handle(async (req, res) => send(res, 200, "Bulk preview", await Extras.bulkPreview(callerOf(req), req.body ?? {}))));
router.post("/sales-targets/bulk/commit", ...gate("create"), handle(async (req, res) => {
  const r = await Extras.bulkCommit(callerOf(req), req.body ?? {});
  send(res, r.replayed ? 200 : 201, r.replayed ? "Already committed (same idempotencyKey)" : `${r.summary.targets} targets created`, r);
}));
router.get("/sales-targets/bulk/:batchId", ...gate("create"), handle(async (req, res) => send(res, 200, "Bulk result", await Extras.bulkResult(callerOf(req), String(req.params.batchId)))));
router.get("/sales-targets/eligibility", ...gate("view"), handle(async (req, res) => send(res, 200, "Sales eligibility", await Extras.listEligibility(callerOf(req)))));
router.patch("/sales-targets/eligibility/:userId", ...gate("update"), handle(async (req, res) =>
  send(res, 200, "Sales eligibility updated", await Extras.setEligibility(callerOf(req), Service.parseId(req.params.userId, "userId"), req.body ?? {}))));

router.get("/incentives/mine", ...open, handle(async (req, res) => send(res, 200, "My incentives", await Incentives.getMyIncentives(callerOf(req)))));
router.get("/incentives/statement", ...open, handle(async (req, res) => send(res, 200, "Incentive statement", await Incentives.getStatement(callerOf(req), req.query))));
router.get("/incentives/statements", ...open, handle(async (req, res) => send(res, 200, "Incentive statements", await Incentives.listStatements(callerOf(req), req.query))));
router.get("/incentives/months", ...open, handle(async (req, res) => send(res, 200, "Incentive months", await Incentives.listMonths(callerOf(req)))));
router.post("/incentives/months/:month/finalize", ...open, handle(async (req, res) => send(res, 200, "Month finalised", await Incentives.finalizeMonth(callerOf(req), String(req.params.month)))));
router.post("/incentives/payouts", ...open, handle(async (req, res) => send(res, 201, "Payment recorded", await Incentives.recordPayout(callerOf(req), req.body ?? {}))));
router.post("/incentives/payouts/:id/reverse", ...open, handle(async (req, res) => send(res, 200, "Payment reversed", await Incentives.reversePayout(callerOf(req), idOf(req), req.body ?? {}))));
router.get("/incentives/rules", ...open, handle(async (req, res) => send(res, 200, "Incentive rules", await Incentives.listRules(callerOf(req), req.query))));
router.post("/incentives/rules/preview", ...open, handle(async (req, res) => send(res, 200, "Rule preview", await Incentives.previewRule(callerOf(req), req.body ?? {}))));
router.post("/incentives/rules", ...open, handle(async (req, res) => send(res, 201, "Incentive rule saved", await Incentives.createRule(callerOf(req), req.body ?? {}))));
router.get("/incentives/rules/:id", ...open, handle(async (req, res) => send(res, 200, "Incentive rule", await Incentives.getRule(callerOf(req), idOf(req)))));
router.patch("/incentives/rules/:id", ...open, handle(async (req, res) => send(res, 200, "Incentive rule updated", await Incentives.updateRule(callerOf(req), idOf(req), req.body ?? {}))));
router.post("/incentives/rules/:id/publish", ...open, handle(async (req, res) => send(res, 200, "Incentive rule published", await Incentives.publishRule(callerOf(req), idOf(req)))));
router.post("/incentives/rules/:id/cancel", ...open, handle(async (req, res) => send(res, 200, "Incentive rule cancelled", await Incentives.cancelRule(callerOf(req), idOf(req), req.body ?? {}))));

router.get("/sales-targets/employees/:userId", ...gate("view"), handle(async (req, res) =>
  send(res, 200, "Employee targets", await Service.getEmployeeTargets(callerOf(req), req.params.userId, req.query))));

router.get("/sales-targets", ...gate("view"), handle(async (req, res) => send(res, 200, "Sales targets", await Service.listTargets(callerOf(req), req.query))));
router.post("/sales-targets", ...gate("create"), handle(async (req, res) => {
  const r = await Service.createTargets(callerOf(req), req.body ?? {});
  send(res, 201, r.created > 1 ? `${r.created} targets created` : "Target created", r);
}));

router.get("/sales-targets/:id", ...gate("view"), handle(async (req, res) => send(res, 200, "Target details", await Service.getTargetDetails(callerOf(req), idOf(req)))));
router.patch("/sales-targets/:id", ...gate("update"), handle(async (req, res) => {
  const r = await Service.updateTarget(callerOf(req), idOf(req), req.body ?? {});
  send(res, 200, r.change === "cancelled" ? "Target cancelled" : r.change === "unchanged" ? "Nothing changed" : "Target updated", r);
}));
router.get("/sales-targets/:id/series", ...gate("view"), handle(async (req, res) => send(res, 200, "Achievement series", await Extras.targetSeries(callerOf(req), idOf(req), req.query))));
router.get("/sales-targets/:id/history", ...gate("view"), handle(async (req, res) => send(res, 200, "Target history", await Service.getTargetHistory(callerOf(req), idOf(req)))));
router.get("/sales-targets/:id/orders", ...gate("view"), handle(async (req, res) => send(res, 200, "Target orders", await Service.getTargetOrders(callerOf(req), idOf(req), req.query))));
// Team split set by the manager: the team's manager (or an admin with update); checked in the service.
router.put("/sales-targets/:id/split", ...gate("view"), handle(async (req, res) => send(res, 200, "Team split saved", await Service.saveSplit(callerOf(req), idOf(req), req.body))));
// A manager gives part of their own target to members of their team (permission checked in the service).
router.get("/sales-targets/:id/hand-off", ...gate("view"), handle(async (req, res) => send(res, 200, "Hand-off options", await Service.getHandOff(callerOf(req), idOf(req)))));
router.post("/sales-targets/:id/hand-off", ...gate("view"), handle(async (req, res) => send(res, 200, "Target shared with the team", await Service.handOffTarget(callerOf(req), idOf(req), req.body ?? {}))));
router.post("/sales-targets/:id/recalculate", ...gate("update"), handle(async (req, res) => {
  const caller = callerOf(req);
  if (Service.isEmployee(caller)) throw new ServiceError("Employees can't recalculate targets", 403);
  const id = idOf(req);
  await Service.findVisibleTarget(caller, id); // scope check (404 outside it)
  send(res, 200, "Target recalculated", { targetId: id, ...(await recalculateTarget(id)) });
}));

export default router;
