import { mongoRef, mongoRefs } from "../../common/mongoReferences";
import TypeGoose, { index, prop } from "@typegoose/typegoose";
import { BaseModelClass, baseModelOptions } from "../../node-base/baseClasses";
const { getModelForClass } = TypeGoose;

@index({ organizationId: 1, employeeId: 1, startedAt: -1 })
@index({ organizationId: 1, taskId: 1, startedAt: -1 })
@index({ organizationId: 1, taskId: 1, endedAt: 1 })
export class TaskTimeSessionClass extends BaseModelClass<TaskTimeSessionClass> {
  @mongoRef("OrganizationClass", true) organizationId!: string;
  @mongoRef("ProjectClass", true) projectId!: string;
  @mongoRef("ProjectTaskClass", true) taskId!: string;
  @mongoRef("EmployeeClass") employeeId?: string;
  @mongoRef("UserClass", true) startedByUserId!: string;
  @prop({ required: true }) startedAt!: Date;
  @prop() endedAt?: Date;
  @prop({ min: 0 }) durationSeconds?: number;
  @prop({
    enum: ["pause", "status_change", "checkout", "auto_done", "auto_pause"],
  })
  stopReason?: string;
}

// Older sessions may have start and end times without a saved duration.
export const recordedSessionSeconds = {
  $ifNull: [
    "$durationSeconds",
    { $max: [0, { $floor: { $divide: [{ $subtract: ["$endedAt", "$startedAt"] }, 1000] } }] },
  ],
};
export default getModelForClass(TaskTimeSessionClass, baseModelOptions);
