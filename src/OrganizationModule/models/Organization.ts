import { mongoRef } from "../../common/mongoReferences";
import TypeGoose, { DocumentType, index, prop } from "@typegoose/typegoose";
import { BaseModelClass, baseModelOptions } from "../../node-base/baseClasses";
import { constants } from "../../node-base/constants";

const { getModelForClass } = TypeGoose;

@index({ slug: 1 }, { unique: true })
@index({ ownerUserId: 1, status: 1 })
@index({ ownerUserId: 1, setupRequestId: 1 }, {
  unique: true,
  partialFilterExpression: { setupRequestId: { $type: "string" } },
})
export class OrganizationClass extends BaseModelClass<OrganizationClass> {
  @prop({ enum: ["pending", "free", "business"] }) public billingPlan?: "pending" | "free" | "business";
  @prop() public stripeCustomerId?: string;
  @prop() public stripeSubscriptionId?: string;
  @prop() public billingCheckoutAttempt?: string;
  @prop() public billingCheckoutInterval?: string;
  @prop() public stripeCheckoutSessionId?: string;
  @prop() public billingEmployeeLockUntil?: Date;
  @mongoRef("UserClass") public ownerUserId?: string;
  @prop() public setupRequestId?: string;
  @prop({ default: 1 }) public tenantSchemaVersion!: number;
  @prop({ default: 0 }) public membershipVersion!: number;
  @prop({ required: true, trim: true }) public name!: string;
  @prop({ trim: true }) public legalName?: string;
  @prop({ required: true, trim: true, lowercase: true }) public slug!: string;
  @prop({ required: true, default: "UTC" }) public timezone!: string;
  @prop({ trim: true, uppercase: true }) public country?: string;
  @prop({ trim: true }) public industry?: string;
  @prop({ trim: true }) public teamSize?: string;
  @prop({ trim: true }) public phone?: string;
  @prop({ trim: true }) public website?: string;
  @prop({ default: false }) public standupEnabled?: boolean;
  @prop({ required: true, default: 0 }) public employeeSequence!: number;
  @prop({ default: "en" }) public defaultLocale?: string;
  @prop({
    default: "active",
    enum: ["active", "suspended", "archived", "provisioning"],
  })
  public status!: string;

  public async display(
    this: DocumentType<OrganizationClass>,
    {
      reset = false,
      includes = [],
      excludes = [],
      detail = false,
      baseData = {},
    }: {
      reset?: boolean;
      includes?: any[];
      excludes?: string[];
      detail?: boolean;
      baseData?: Record<string, any>;
    } = {},
  ) {
    let data: Record<string, any> = { [constants.fields.id]: this.id };
    if (!reset)
      data = {
        [constants.fields.id]: this.id,
        [constants.fields.Organization.name]: this.name,
        ownerUserId: this.ownerUserId,
        [constants.fields.Organization.legalName]: this.legalName,
        [constants.fields.Organization.slug]: this.slug,
        [constants.fields.Organization.timezone]: this.timezone,
        country: this.country,
        [constants.fields.Organization.defaultLocale]: this.defaultLocale,
        [constants.fields.Organization.status]: this.status,
      };
    if (detail)
      data = {
        ...data,
        industry: this.industry,
        teamSize: this.teamSize,
        phone: this.phone,
        website: this.website,
        [constants.fields.createdAt]: this.createdAt,
        [constants.fields.updatedAt]: this.updatedAt,
      };
    data = { ...data, ...baseData };
    return this.display__includes_excludes({ data, reset, includes, excludes });
  }
}

export default getModelForClass(OrganizationClass, baseModelOptions);
