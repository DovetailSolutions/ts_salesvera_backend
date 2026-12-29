import { Router } from "express";
import { tokenCheck } from "../../config/jwtVerify";
import { checkPermission } from "../../config/checkPermission";
import * as PolicyController from "./attendancePolicy.controller";

// ============================================================
// Attendance policy routes — mounted at "/admin" in server.ts.
// Reading needs attendance:view, saving attendance:update. Managers may read
// (view only); saving and every other change is admin / owner only. Preview only
// classifies sample data and saves nothing.
// ============================================================
const router = Router();

router.get("/attendance-policies", tokenCheck, checkPermission("attendance", "view"), PolicyController.getPolicies);
router.post("/attendance-policies/preview", tokenCheck, checkPermission("attendance", "view"), PolicyController.previewPolicy);
router.post("/attendance-policies", tokenCheck, checkPermission("attendance", "update"), PolicyController.savePolicy);
// Admin / owner only (checked in the service): impact on real attendance (read-only),
// a shift going back to the company-wide rules, cancelling a not-yet-started version.
router.post("/attendance-policies/impact", tokenCheck, checkPermission("attendance", "view"), PolicyController.previewImpact);
router.post("/attendance-policies/follow-company", tokenCheck, checkPermission("attendance", "update"), PolicyController.followCompany);
router.delete("/attendance-policies/:id", tokenCheck, checkPermission("attendance", "update"), PolicyController.cancelPolicy);

export default router;
