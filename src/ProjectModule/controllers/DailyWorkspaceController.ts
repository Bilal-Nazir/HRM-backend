import { Response } from "express";
import { AuthenticatedRequest } from "../../AuthModule/utils/types";
import {
  ForbiddenException,
  ValidationException,
  sendResponseObject,
} from "../../node-base/utils";
import {
  reportDay,
  reportMidnight,
  nextReportDay,
  taskSessionSeconds,
  uniqueTaskSessions,
} from "../../AttendanceModule/utils/taskActivityReport";
import ProjectModel from "../models/Project";
import ProjectMemberModel from "../models/ProjectMember";
import ProjectTaskModel from "../models/ProjectTask";
import WorkflowStatusModel from "../models/WorkflowStatus";
import TaskTimeSessionModel from "../models/TaskTimeSession";
import ProjectReminderModel from "../models/ProjectReminder";
import ProjectActivityModel from "../models/ProjectActivity";
import { recordedTaskSecondsById } from "../services/taskTimeTotals";

const dailyTaskFields = "key title projectId workflowStatusId priority createdAt startDate dueDate completedAt autoPaused autoPausedAt timeStartedAt timeStoppedAt accumulatedSeconds";

// Always derive the employee and company from the session, never from filters.
export async function dailyWorkspace(req: AuthenticatedRequest, res: Response) {
  const { organizationId, employeeId } = req.auth!;
  if (!employeeId) throw new ForbiddenException();
  const requestedPeriod = req.query.period;
  if (requestedPeriod !== undefined && requestedPeriod !== "today" && requestedPeriod !== "month" && requestedPeriod !== "all") {
    throw new ValidationException("Choose a valid task period");
  }
  const period = requestedPeriod ?? "today";
  const timeZone =
    typeof req.query.timezone === "string" ? req.query.timezone : "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format();
  } catch {
    throw new ValidationException("Choose a valid time zone");
  }
  const now = new Date(),
    day = reportDay(now, timeZone);
  const todayFrom = reportMidnight(day, timeZone);
  const to = reportMidnight(nextReportDay(day), timeZone);
  const month = day.slice(0, 7);
  const monthStart = `${month}-01`;
  const nextMonth = new Date(`${monthStart}T12:00:00Z`);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const monthEnd = nextMonth.toISOString().slice(0, 10);
  const monthFrom = reportMidnight(monthStart, timeZone);
  const monthTo = reportMidnight(monthEnd, timeZone);
  const from = period === "all" ? new Date(0) : period === "month" ? monthFrom : todayFrom;
  const inPeriod = (date?: string) => !!date && (period === "all" || (period === "today" ? date === day : date.startsWith(month)));
  const timestampInPeriod = (date?: Date) => !!date && date >= from && date < (period === "month" ? monthTo : to);
  const memberships = await ProjectMemberModel.distinct("projectId", {
    organizationId,
    employeeId,
    status: "active",
    isDeleted: { $ne: true },
  });
  const projects = await ProjectModel.find({
    organizationId,
    _id: { $in: memberships },
    status: { $ne: "archived" },
    isDeleted: { $ne: true },
  })
    .select("name key")
    .lean();
  const projectIds = projects.map((project) => String(project._id));
  const scope = {
    organizationId,
    projectId: { $in: projectIds },
    isDeleted: { $ne: true },
  };
  const [assigned, statuses, sessions, reminders, movedTaskIds] = await Promise.all([
    ProjectTaskModel.find({ ...scope, assigneeEmployeeIds: employeeId })
      .select(dailyTaskFields)
      .lean(),
    WorkflowStatusModel.find(scope).select("name category").lean(),
    TaskTimeSessionModel.find({
      ...scope,
      employeeId,
      startedAt: { $lt: to },
      $or: [{ endedAt: { $gt: from } }, { endedAt: { $exists: false } }],
    })
      .select("taskId startedAt endedAt")
      .lean(),
    ProjectReminderModel.find({
      ...scope,
      scheduledAt: { $gte: monthFrom, $lt: monthTo },
    })
      .select("title projectId taskId scheduledAt")
      .sort({ scheduledAt: 1 })
      .lean(),
    requestedPeriod && period !== "all" ? ProjectActivityModel.distinct("taskId", {
      ...scope,
      action: "task.status_changed",
      "changes.reason": { $ne: "column_archived" },
      createdAt: { $gte: from, $lt: now },
    }) : [],
  ]);
  // Include work recorded in the period even if a task has since been reassigned.
  const assignedIds = new Set(assigned.map((task) => String(task._id)));
  const historicIds = [
    ...new Set(sessions.map((session) => String(session.taskId))),
  ].filter((id) => !assignedIds.has(id));
  const historic = historicIds.length
    ? await ProjectTaskModel.find({ ...scope, _id: { $in: historicIds } })
        .select(dailyTaskFields)
        .lean()
    : [];
  const accessibleIds = new Set(
    [...assigned, ...historic].map((task) => String(task._id)),
  );
  const secondsByTask = new Map<string, number>();
  const running = new Set<string>();
  for (const session of uniqueTaskSessions(sessions)) {
    const id = String(session.taskId);
    if (!accessibleIds.has(id)) continue;
    const seconds = taskSessionSeconds(session, from, to, now);
    const isRunning = !session.endedAt && session.startedAt <= now;
    if (seconds > 0 || isRunning) secondsByTask.set(id, (secondsByTask.get(id) || 0) + seconds);
    if (isRunning) running.add(id);
  }
  const statusMap = new Map(
    statuses.map((status) => [
      String(status._id),
      { name: status.name, category: status.category },
    ]),
  );
  const projectMap = new Map(
    projects.map((project) => [
      String(project._id),
      { id: String(project._id), name: project.name, key: project.key },
    ]),
  );
  const visibleTasks = [...assigned, ...historic];
  const movedTasks = new Set(movedTaskIds.map(String));
  const tasks = visibleTasks.map((task) => {
    const id = String(task._id);
    const assignedToMe = assignedIds.has(id);
    // Due dates are stored as calendar dates. Start and completion times use the dashboard timezone.
    const dueDay = task.dueDate?.toISOString().slice(0, 10);
    const status = statusMap.get(String(task.workflowStatusId)) || { name: "Unknown", category: "unknown" };
    const dueInPeriod = inPeriod(dueDay);
    const completedInPeriod = status.category === "done" && (period === "all" || timestampInPeriod(task.completedAt));
    const isRelevant = status.category === "done" ? completedInPeriod : period === "all" || dueInPeriod ||
      [task.createdAt, task.startDate, task.timeStoppedAt, task.autoPausedAt].some(timestampInPeriod) || movedTasks.has(id);
    return {
      id,
      key: task.key,
      title: task.title,
      projectId: String(task.projectId),
      project: projectMap.get(String(task.projectId)),
      status,
      priority: task.priority,
      startDate: task.startDate,
      dueDate: task.dueDate,
      dueDay,
      startDay: task.startDate ? reportDay(task.startDate, timeZone) : undefined,
      completedDay: task.completedAt ? reportDay(task.completedAt, timeZone) : undefined,
      completedToday: !!task.completedAt && task.completedAt >= todayFrom && task.completedAt < to,
      completedInPeriod,
      dueInPeriod,
      overdueInPeriod: !!dueDay && dueDay < day && (period !== "month" || dueInPeriod),
      inPeriod: (assignedToMe && isRelevant) || secondsByTask.has(id),
      assigned: assignedToMe,
      autoPaused: task.autoPaused,
      trackedSeconds: secondsByTask.get(id) || 0,
      totalTrackedSeconds: task.accumulatedSeconds || 0,
      runningForMe: running.has(id),
    };
  });
  const shown = tasks.filter((task) => requestedPeriod
    ? task.inPeriod || (task.assigned && [task.startDay, task.dueDay, task.completedDay].some((date) => date?.startsWith(month)))
    : task.status.category !== "done" || task.completedToday || (task.assigned && task.completedDay?.startsWith(month)) || task.trackedSeconds > 0);
  const timedTaskIds = new Set(shown.filter((task) => !requestedPeriod || task.inPeriod).map((task) => task.id));
  const recordedTotals = await recordedTaskSecondsById(organizationId!, visibleTasks.filter((task) =>
    timedTaskIds.has(String(task._id)) && (task.timeStoppedAt || task.autoPaused || statusMap.get(String(task.workflowStatusId))?.category === "paused")
  ));
  const mine = tasks.filter((task) => task.assigned && (!requestedPeriod || task.inPeriod));
  const open = mine.filter((task) => task.status.category !== "done");
  const due = open.filter((task) => task.dueInPeriod).length;
  const completed = mine.filter((task) => task.completedInPeriod).length;
  const trackedSeconds = [...secondsByTask.values()].reduce((sum, seconds) => sum + seconds, 0);
  return sendResponseObject({
    res,
    data: {
      day,
      period,
      timeZone,
      serverNow: now,
      stats: {
        assigned: mine.length,
        backlog: open.filter((task) => task.status.category === "todo").length,
        inProgress: open.filter(
          (task) => task.status.category === "in_progress",
        ).length,
        paused: open.filter((task) => task.status.category === "paused").length,
        due,
        overdue: open.filter((task) => task.overdueInPeriod).length,
        completed,
        workedOn: secondsByTask.size,
        trackedSeconds,
        ...(!requestedPeriod && { dueToday: due, completedToday: completed, workedOnToday: secondsByTask.size, trackedSecondsToday: trackedSeconds }),
        runningTimers: running.size,
      },
      tasks: shown.map((task) => ({
        ...task,
        totalTrackedSeconds: Math.max(task.totalTrackedSeconds, recordedTotals.get(task.id) || 0),
        ...(!requestedPeriod && { trackedSecondsToday: task.trackedSeconds }),
      })),
      reminders: reminders.map((reminder) => ({
        id: String(reminder._id),
        title: reminder.title,
        taskId: reminder.taskId,
        scheduledAt: reminder.scheduledAt,
        project: projectMap.get(String(reminder.projectId)),
      })),
    },
  });
}
