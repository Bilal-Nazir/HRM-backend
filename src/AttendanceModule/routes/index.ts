import { Router } from "express";
import {
  authMiddleware,
  requireOrganization,
  requireBusinessPlan,
} from "../../AuthModule/utils/authMiddleware";
import { asyncWrapper } from "../../node-base/utils";
import AttendanceController from "../controllers/AttendanceController";
import * as locationReview from "../controllers/LocationReviewController";
import * as standup from "../controllers/StandupController";
import { performanceReport } from "../controllers/PerformanceReportController";
const router = Router();
router.get("/standup", authMiddleware(["attendance.read.self"]), requireOrganization, asyncWrapper(standup.standupStatus));
router.get("/standup/tasks", authMiddleware(["attendance.read.self"]), requireOrganization, requireBusinessPlan, asyncWrapper(standup.standupTaskOptions));
router.patch("/standup", authMiddleware(["organization.update"]), requireOrganization, requireBusinessPlan, asyncWrapper(standup.updateStandup));
router.get("/standup/reports", authMiddleware(["organization.update"]), requireOrganization, requireBusinessPlan, asyncWrapper(standup.standupReports));
router.get("/performance-report", authMiddleware(["attendance.read.team", "employee.read.all"]), requireOrganization, requireBusinessPlan, asyncWrapper(performanceReport));
router.get("/location-requests", authMiddleware(["attendance.read.self"]), requireOrganization, asyncWrapper(locationReview.listLocationRequests));
router.post("/location-requests", authMiddleware(["attendance.checkin"]), requireOrganization, asyncWrapper(locationReview.createLocationRequest));
router.patch("/location-requests/:requestId/cancel", authMiddleware(["attendance.checkin"]), requireOrganization, asyncWrapper(locationReview.cancelLocationRequest));
router.patch("/location-requests/:requestId/review", authMiddleware(["organization.update"]), requireOrganization, asyncWrapper(locationReview.reviewLocationRequest));
router.patch("/:attendanceId/location", authMiddleware(["organization.update"]), requireOrganization, asyncWrapper(locationReview.correctAttendanceLocation));
router.get(
  "/schedule",
  authMiddleware(["organization.read"]),
  asyncWrapper(AttendanceController.getScheduleController),
);
router.patch(
  "/schedule",
  authMiddleware(["organization.update"]),
  asyncWrapper(AttendanceController.updateScheduleController),
);
router.get(
  "/summary",
  authMiddleware(["attendance.read.self"]),
  asyncWrapper(AttendanceController.summaryController),
);
router.get(
  "/manage",
  authMiddleware(["attendance.read.team", "employee.read.all"]),
  requireOrganization,
  asyncWrapper(AttendanceController.manageController),
);
router.get(
  "/activity-options",
  authMiddleware(["attendance.read.team", "employee.read.all"]),
  requireOrganization,
  asyncWrapper(AttendanceController.activityOptionsController),
);
router.get(
  "/employee-activity",
  authMiddleware(["attendance.read.team", "employee.read.all"]),
  requireOrganization,
  requireBusinessPlan,
  asyncWrapper(AttendanceController.employeeActivityController),
);
router.post(
  "/check-in",
  authMiddleware(["attendance.checkin"]),
  asyncWrapper(AttendanceController.checkInController),
);
router.post(
  "/check-out",
  authMiddleware(["attendance.checkin"]),
  asyncWrapper(AttendanceController.checkOutController),
);
router.get(
  "/history",
  authMiddleware(["attendance.read.self"]),
  asyncWrapper(AttendanceController.viewController),
);
export default router;
