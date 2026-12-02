import TaskTimeSessionModel, { recordedSessionSeconds } from "../models/TaskTimeSession";

export async function recordedTaskSecondsById(organizationId: string, tasks: { _id: unknown; timeStartedAt?: Date }[]) {
  // A running task snapshot already carries the recorded time before its open session.
  const taskIds = tasks.filter((task) => !task.timeStartedAt).map((task) => String(task._id));
  if (!taskIds.length) return new Map<string, number>();
  const rows = await TaskTimeSessionModel.aggregate<{ _id: string; seconds: number }>([
    { $match: { organizationId, taskId: { $in: taskIds }, isDeleted: { $ne: true }, endedAt: { $type: "date" } } },
    { $group: { _id: { taskId: "$taskId", startedAt: "$startedAt" }, seconds: { $max: recordedSessionSeconds } } },
    { $group: { _id: "$_id.taskId", seconds: { $sum: "$seconds" } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row.seconds]));
}
