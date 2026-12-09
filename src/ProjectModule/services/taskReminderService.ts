import ProjectTaskModel from "../models/ProjectTask";
import WorkflowStatusModel from "../models/WorkflowStatus";
import ProjectReminderModel from "../models/ProjectReminder";
import ProjectMemberModel from "../models/ProjectMember";
import ProjectModel from "../models/Project";
import { createNotifications, notifyEmployees, userRecipientsForEmployees } from "../../NotificationModule/services/notificationService";
import { logger } from "../../node-base/utils";

const REMINDER_WINDOW_MS = 24 * 60 * 60 * 1000;
const SCAN_INTERVAL_MS = 15 * 1000;
let scanInProgress = false;
let calendarScanInProgress = false;
const legacyReminderCutoff = new Date();

export async function sendScheduledProjectReminders() {
  if (calendarScanInProgress) return;
  calendarScanInProgress = true;
  try {
    const pending = await ProjectReminderModel.find({
      isDeleted: { $ne: true }, notifiedAt: { $exists: false }, scheduledAt: { $lte: new Date() },
      $or: [{ alertPending: true }, { scheduledAt: { $gte: legacyReminderCutoff } }],
    }).sort({ scheduledAt: 1 }).limit(200).lean();
    for (const reminder of pending) {
      const organizationId = String(reminder.organizationId), projectId = String(reminder.projectId);
      const notifiedAt = new Date();
      const claimed = await ProjectReminderModel.findOneAndUpdate(
        { _id: reminder._id, scheduledAt: reminder.scheduledAt, notifiedAt: { $exists: false }, isDeleted: { $ne: true } },
        { $set: { notifiedAt } }, { new: true },
      );
      if (!claimed) continue;
      try {
        const project = await ProjectModel.findOne({ _id: projectId, organizationId, status: { $ne: "archived" }, isDeleted: { $ne: true } }).select("name");
        if (!project) continue;
        const task = claimed.taskId ? await ProjectTaskModel.findOne({ _id: claimed.taskId, organizationId, projectId, isDeleted: { $ne: true } }).select("_id") : null;
        const recipients = await ProjectMemberModel.distinct("employeeId", { organizationId, projectId, status: "active", isDeleted: { $ne: true } });
        const recipientEmployees = await userRecipientsForEmployees(organizationId, recipients.map(String));
        await createNotifications({
          organizationId, recipientUserIds: [...recipientEmployees.keys(), String(claimed.createdBy)], recipientEmployees, projectId, taskId: task?.id,
          type: "project.reminder_due", title: `Reminder in ${project.name}`, message: claimed.title,
          href: task ? `/projects/${projectId}/tasks/${task.id}` : `/projects/${projectId}?view=calendar`,
        });
      } catch (error) {
        await ProjectReminderModel.updateOne({ _id: reminder._id, notifiedAt }, { $unset: { notifiedAt: 1 } });
        logger.error("Unable to send project reminder", { error });
      }
    }
  } finally {
    calendarScanInProgress = false;
  }
}

export async function sendUpcomingTaskReminders() {
  if (scanInProgress) return;
  scanInProgress = true;
  try {
    const now = new Date();
    const windowEnd = new Date(now.getTime() + REMINDER_WINDOW_MS);
    const candidates = await ProjectTaskModel.find({
      isDeleted: { $ne: true },
      reminder24hSentAt: { $exists: false },
      "assigneeEmployeeIds.0": { $exists: true },
      dueDate: { $gt: now, $lte: windowEnd },
    }).lean();
    if (!candidates.length) return;

    const projectIds = [...new Set(candidates.map((task: any) => String(task.projectId)))];
    const activeStatuses = await WorkflowStatusModel.find({
      projectId: { $in: projectIds },
      category: { $in: ["todo", "in_progress"] },
      isArchived: false,
      isDeleted: { $ne: true },
    }).select("_id").lean();
    const activeStatusIds = new Set(activeStatuses.map((status: any) => String(status._id)));

    for (const task of candidates as any[]) {
      if (!activeStatusIds.has(String(task.workflowStatusId))) continue;
      const dueDate = new Date(task.dueDate);
      if (dueDate <= now || dueDate > windowEnd) continue;

      const claimed = await ProjectTaskModel.findOneAndUpdate(
        { _id: task._id, reminder24hSentAt: { $exists: false } },
        { $set: { reminder24hSentAt: new Date() } },
        { new: true },
      );
      if (!claimed) continue;
      try {
        await notifyEmployees({
          organizationId: String(task.organizationId),
          employeeIds: task.assigneeEmployeeIds.map(String),
          type: "project.task_upcoming",
          title: "Task due within 24 hours",
          message: `${task.key}: ${task.title} · ${dueDate.toLocaleString("en-US", { hour12: true })}`,
          href: `/projects/${task.projectId}/tasks/${task._id}`,
          projectId: String(task.projectId),
          taskId: String(task._id),
        });
        logger.info(`Sent due-date reminder for ${task.key}`);
      } catch (error) {
        await ProjectTaskModel.updateOne({ _id: task._id }, { $unset: { reminder24hSentAt: 1 } });
        logger.error(`Unable to send upcoming reminder for ${task.key}`, { error });
      }
    }
  } finally {
    scanInProgress = false;
  }
}

export function startTaskReminderWorker() {
  const scan = () => {
    void sendUpcomingTaskReminders().catch((error) => logger.error("Task reminder scan failed", { error }));
    void sendScheduledProjectReminders().catch((error) => logger.error("Project reminder scan failed", { error }));
  };
  scan();
  const timer = setInterval(scan, SCAN_INTERVAL_MS);
  timer.unref();
  return timer;
}
