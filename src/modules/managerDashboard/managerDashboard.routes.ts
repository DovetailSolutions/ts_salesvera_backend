import { Router } from "express";
import { tokenCheck } from "../../config/jwtVerify";
import { authorizeRoles } from "../../app/middlewear/rbac";
import * as Controller from "./managerDashboard.controller";

// Manager home screen. Manager role only; each block inside is also gated by
// the manager's own permissions (see managerDashboard.service.ts).
const router = Router();
router.get("/manager-dashboard/today", tokenCheck, authorizeRoles("manager"), Controller.getToday);
export default router;
