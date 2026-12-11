import { NextFunction, Response } from "express";
import { AuthenticatedRequest } from "../../AuthModule/utils/types";
import { BaseControllerClass } from "../../node-base/baseClasses";
import { constants } from "../../node-base/constants";
import { validationRulesType } from "../../node-base/validator";
import {
  ObjectNotFoundException,
  sendResponseObject,
} from "../../node-base/utils";
import AnnouncementModel, { AnnouncementClass } from "../models/Announcement";
import EmployeeModel from "../../EmployeeModule/models/Employee";
import NotificationModel from "../../NotificationModule/models/Notification";
import { notifyOrganizationEmployees } from "../../NotificationModule/services/notificationService";

const fields = constants.fields.Announcement;
const statuses = constants.statics.enums.Announcement.status;

export class AnnouncementControllerClass extends BaseControllerClass<AnnouncementClass> {
  _Model = AnnouncementModel;
  _modelName = fields.Announcement;
  _validationRules: validationRulesType = {
    category: [{ rule: "datatype", datatype: "String" }, { rule: "maxLength", length: 60 }],
    [fields.title]: [
      { rule: "required" },
      { rule: "datatype", datatype: "String" },
      { rule: "maxLength", length: 160 },
    ],
    [fields.content]: [
      { rule: "required" },
      { rule: "datatype", datatype: "String" },
      { rule: "maxLength", length: 5000 },
    ],
    [fields.status]: [
      { rule: "required" },
      { rule: "choices", options: Object.values(statuses) },
    ],
  };

  private notifyPublished(req: AuthenticatedRequest, title: string, id: string) {
    return notifyOrganizationEmployees({
      organizationId: req.auth!.organizationId!,
      actorUserId: req.auth!.userId,
      type: "announcement.published",
      title: "New announcement",
      message: title,
      href: `/announcements?announcement=${id}`,
    }).catch(console.error);
  }

  private list = async (
    req: AuthenticatedRequest,
    res: Response,
    publishedOnly: boolean,
  ) => {
    const page = Math.max(Math.floor(Number(req.query.page)) || 1, 1);
    const limit = Math.min(
      Math.max(Math.floor(Number(req.query.size)) || 10, 1),
      100,
    );
    const category = typeof req.query.category === "string" ? req.query.category.trim().slice(0, 60) : "";
    const scope = {
      [fields.organizationId]: req.auth!.organizationId,
      isDeleted: { $ne: true },
      ...(publishedOnly ? { [fields.status]: statuses.published } : {}),
    };
    const readFilter = {
      ...scope,
      ...(category === "General" ? { $or: [{ category }, { category: { $exists: false } }] } : category ? { category } : {}),
    };
    const [objs, totalCount, categories] = await Promise.all([
      this.dbReadRecords({
        readFilter,
        page,
        limit,
        paginate: true,
        sort: { createdAt: -1, _id: -1 },
        baseFilter: false,
      }),
      this.dbCountDocs({ readFilter, baseFilter: false }),
      AnnouncementModel.distinct("category", scope),
    ]);
    const readers = new Map<string, Map<string, string>>();
    const showReaders = !publishedOnly && req.auth!.billingPlan !== "free";
    if (showReaders && objs.length) {
      const receipts = await NotificationModel.find({
        organizationId: req.auth!.organizationId,
        type: "announcement.published",
        href: { $in: objs.map(obj => `/announcements?announcement=${obj.id}`) },
        announcementReadAt: { $exists: true },
        recipientEmployeeId: { $exists: true },
      }).select("href recipientEmployeeId").lean();
      const employees = await EmployeeModel.find({
        organizationId: req.auth!.organizationId,
        _id: { $in: receipts.map(receipt => receipt.recipientEmployeeId) },
      }).select("firstName lastName").lean();
      const names = new Map(employees.map(employee => [String(employee._id), `${employee.firstName} ${employee.lastName}`]));
      for (const receipt of receipts) {
        const employeeId = String(receipt.recipientEmployeeId);
        const name = names.get(employeeId);
        if (!name) continue;
        const id = receipt.href.split("=")[1];
        const people = readers.get(id) ?? new Map<string, string>();
        people.set(employeeId, name);
        readers.set(id, people);
      }
    }
    return sendResponseObject({
      res,
      data: {
        [this._modelNamePlural]: await Promise.all(
          objs.map(async (obj) => {
            const data = await obj.display();
            if (!showReaders) return data;
            const names = [...(readers.get(obj.id)?.values() ?? [])].sort();
            return { ...data, readCount: names.length, readerNames: names };
          }),
        ),
        totalCount,
        categories: [...new Set(["General", ...categories.filter(Boolean)])].sort(),
        page,
        lastPage: Math.ceil(totalCount / limit),
      },
    });
  };

  public deleteController = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const obj = await AnnouncementModel.findOne({ _id: req.params.id, organizationId: req.auth!.organizationId, isDeleted: { $ne: true } });
    if (!obj) return next(new ObjectNotFoundException("Announcement"));
    obj.isDeleted = true;
    await obj.save();
    return sendResponseObject({ res, data: { id: obj.id, deleted: true } });
  };

  public viewController = (req: AuthenticatedRequest, res: Response) =>
    this.list(req, res, true);
  public manageController = (req: AuthenticatedRequest, res: Response) =>
    this.list(req, res, false);

  public createController = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ) => {
    const { isValid, errorMessages, postData } = await this.validateData({
      data: req.body,
    });
    if (!isValid) return next(errorMessages);
    const obj = await this.dbInsertRecord({
      data: {
        ...postData,
        [fields.organizationId]: req.auth!.organizationId,
        [fields.createdBy]: req.auth!.userId,
      },
    });
    if (obj.status === statuses.published) await this.notifyPublished(req, obj.title, obj.id);
    return sendResponseObject({
      res,
      code: 201,
      data: { [this._modelName]: await obj.display() },
    });
  };

  public updateController = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ) => {
    const { isValid, errorMessages, postData } = await this.validateData({
      data: { ...req.body, [constants.fields.id]: req.params.id },
      validationRules: {
        ...this._validationRules,
        [constants.fields.id]: [
          { rule: "required" },
          { rule: "format", type: "id" },
        ],
      },
    });
    if (!isValid) return next(errorMessages);
    const id = postData[constants.fields.id];
    delete postData[constants.fields.id];
    const previous = await AnnouncementModel.findOne({ _id: id, organizationId: req.auth!.organizationId, isDeleted: { $ne: true } }).select("status");
    if (!previous) return next(new ObjectNotFoundException("Announcement"));
    const obj = await this.dbUpdateRecord({
      readFilter: {
        [constants.fields._id]: id,
        [fields.organizationId]: req.auth!.organizationId,
      },
      data: { $set: postData },
      baseFilter: false,
    });
    if (!obj) return next(new ObjectNotFoundException("Announcement"));
    if (previous.status !== statuses.published && obj.status === statuses.published) await this.notifyPublished(req, obj.title, obj.id);
    return sendResponseObject({
      res,
      data: { [this._modelName]: await obj.display() },
    });
  };
}

export default new AnnouncementControllerClass();
