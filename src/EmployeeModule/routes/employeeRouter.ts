import { Router } from "express";
import { authMiddleware } from "../../AuthModule/utils/authMiddleware";
import { asyncWrapper, ConflictException, ForbiddenException } from "../../node-base/utils";
import Organization from "../../OrganizationModule/models/Organization";
import Employee from "../models/Employee";
import { AuthenticatedRequest } from "../../AuthModule/utils/types";
import EmployeeController from "../controllers/EmployeeController";
export const employeeRouter = Router({ mergeParams: true });
employeeRouter.get(
  "/me",
  authMiddleware(["employee.read.self"]),
  asyncWrapper(EmployeeController.selfController),
);
employeeRouter.patch(
  "/me",
  authMiddleware(["employee.update.self"]),
  asyncWrapper(EmployeeController.selfUpdateController),
);
employeeRouter.post(
  "/create",
  authMiddleware(["employee.create"]),
  asyncWrapper(async (req: AuthenticatedRequest, res, next) => {
    if (req.auth?.billingPlan !== "free") return EmployeeController.createController(req, res, next);
    const organizationId = req.auth.organizationId;
    const now = new Date();
    const lock = new Date(+now + 60_000);
    const acquired = await Organization.updateOne(
      { _id: organizationId, billingPlan: "free", $or: [{ billingEmployeeLockUntil: { $exists: false } }, { billingEmployeeLockUntil: { $lt: now } }] },
      { $set: { billingEmployeeLockUntil: lock } },
    );
    if (!acquired.modifiedCount) throw new ConflictException("Another employee is being added. Try again.");
    try {
      if (await Employee.countDocuments({ organizationId, isDeleted: { $ne: true } }) >= 5)
        throw new ForbiddenException("The Free plan includes up to 5 employees");
      await EmployeeController.createController(req, res, next);
    } finally {
      await Organization.updateOne({ _id: organizationId, billingEmployeeLockUntil: lock }, { $unset: { billingEmployeeLockUntil: 1 } });
    }
  }),
);
employeeRouter.get(
  "/view",
  authMiddleware(["employee.read.all"]),
  asyncWrapper(EmployeeController.viewController),
);
employeeRouter.get(
  "/:id",
  authMiddleware(["employee.read.all"]),
  asyncWrapper(EmployeeController.readController),
);
employeeRouter.post(
  "/:id/reset-password",
  authMiddleware(),
  asyncWrapper(EmployeeController.resetPasswordController),
);
employeeRouter.patch(
  "/:id",
  authMiddleware(),
  asyncWrapper(EmployeeController.updateController),
);
employeeRouter.delete(
  "/:id",
  authMiddleware(["employee.update.employment"]),
  asyncWrapper(EmployeeController.deleteController),
);
