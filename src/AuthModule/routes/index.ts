import { authRateLimit } from "../utils/authRateLimit";
import { Router } from "express";
import { asyncWrapper } from "../../node-base/utils";
import AuthController from "../controllers/AuthController";
import { authMiddleware } from "../utils/authMiddleware";
import { ownProfile, updatePhoto, removePhoto, personPhoto } from "../controllers/ProfileController";
import { requestSignupCode, verifySignupCode, completeEmailSignup } from "../controllers/EmailSignupController";

const AuthRouter = Router();
AuthRouter.get("/profile", authMiddleware([], true), asyncWrapper(ownProfile));
AuthRouter.put("/profile/photo", authMiddleware([], true), asyncWrapper(updatePhoto));
AuthRouter.delete("/profile/photo", authMiddleware([], true), asyncWrapper(removePhoto));
AuthRouter.get("/people/:userId/photo", authMiddleware([], true), asyncWrapper(personPhoto));
AuthRouter.get(
  "/session",
  authMiddleware([], true, true),
  asyncWrapper(AuthController.sessionController),
);
AuthRouter.get(
  "/google/config",
  asyncWrapper(AuthController.googleConfigurationController),
);
AuthRouter.get(
  "/google/challenge",
  authRateLimit,
  asyncWrapper(AuthController.googleChallengeController),
);
AuthRouter.post(
  "/google",
  authRateLimit,
  asyncWrapper(AuthController.googleLoginController),
);
AuthRouter.patch(
  "/profile",
  authMiddleware([], true),
  asyncWrapper(AuthController.updateProfileController),
);
AuthRouter.post(
  "/login",
  authRateLimit,
  asyncWrapper(AuthController.loginController),
);
AuthRouter.post("/signup/code", authRateLimit, asyncWrapper(requestSignupCode));
AuthRouter.post("/signup/verify", authRateLimit, asyncWrapper(verifySignupCode));
AuthRouter.post("/signup/complete", authRateLimit, asyncWrapper(completeEmailSignup));
AuthRouter.post("/refresh", asyncWrapper(AuthController.refreshController));
AuthRouter.post("/logout", asyncWrapper(AuthController.logoutController));
AuthRouter.post(
  "/change-password",
  authMiddleware([], true, true),
  asyncWrapper(AuthController.changePasswordController),
);
export default AuthRouter;
