import UserModel from "../../AuthModule/models/User";
import AuthController from "../../AuthModule/controllers/AuthController";
import { hashPassword } from "../../AuthModule/utils/password";
import { logger } from "../../node-base/utils";

export const createFirstAdminScript = async () => {
  if (await UserModel.exists({})) return;

  const email = "saqib@saqibventures.com";
  const admin = await AuthController.dbInsertRecord({
    data: {
      loginId: email,
      email,
      name: "Super Admin",
      passwordHash: await hashPassword("Admin@123"),
      isActive: true,
      isPlatformAdmin: true,
    },
  });
  logger.info("Initial Super Admin created");
  return admin;
};
