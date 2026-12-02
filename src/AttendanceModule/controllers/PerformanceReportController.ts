import { Response } from "express";
import { isValidObjectId } from "mongoose";
import { AuthenticatedRequest } from "../../AuthModule/utils/types";
import EmployeeModel from "../../EmployeeModule/models/Employee";
import OrganizationModel from "../../OrganizationModule/models/Organization";
import ProjectActivityModel from "../../ProjectModule/models/ProjectActivity";
import ProjectModel from "../../ProjectModule/models/Project";
import ProjectTaskModel from "../../ProjectModule/models/ProjectTask";
import TaskTimeSessionModel from "../../ProjectModule/models/TaskTimeSession";
import WorkflowStatusModel from "../../ProjectModule/models/WorkflowStatus";
import { ObjectNotFoundException, sendResponseObject, ValidationException } from "../../node-base/utils";
import AttendanceModel, { StandupTaskSnapshot } from "../models/Attendance";
import { nextReportDay, reportDay, reportMidnight, taskSessionSeconds, uniqueTaskSessions } from "../utils/taskActivityReport";

const periods = ["daily", "weekly", "monthly", "quarterly", "yearly"] as const;
type Period = typeof periods[number];
const dayKey = (date: Date) => date.toISOString().slice(0, 10);
const secondsBetween = (start: number, end: number) => Math.max(0, Math.floor((end - start) / 1000));

function reportPeriod(anchor: string, period: Period, today: string) {
  const start = new Date(`${anchor}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(anchor) || !Number.isFinite(+start) || dayKey(start) !== anchor || anchor > today) {
    throw new ValidationException("Choose a valid report date up to today.");
  }
  if (period === "weekly") start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  if (period === "monthly") start.setUTCDate(1);
  if (period === "quarterly") start.setUTCMonth(Math.floor(start.getUTCMonth() / 3) * 3, 1);
  if (period === "yearly") start.setUTCMonth(0, 1);
  const end = new Date(start);
  if (period === "daily") end.setUTCDate(end.getUTCDate() + 1);
  if (period === "weekly") end.setUTCDate(end.getUTCDate() + 7);
  if (period === "monthly") end.setUTCMonth(end.getUTCMonth() + 1);
  if (period === "quarterly") end.setUTCMonth(end.getUTCMonth() + 3);
  if (period === "yearly") end.setUTCFullYear(end.getUTCFullYear() + 1);
  end.setUTCDate(end.getUTCDate() - 1);
  return { from: dayKey(start), to: dayKey(end) > today ? today : dayKey(end) };
}

type TaskWork = {
  id: string;
  key?: string;
  title?: string;
  trackedSeconds: number;
  timerSessions: number;
  worked: boolean;
  completed: boolean;
  paused: boolean;
  planned: boolean;
};

export async function performanceReport(req: AuthenticatedRequest, res: Response) {
  const organizationId = req.auth!.organizationId!;
  const rawPeriod = req.query.period ?? "weekly";
  if (!periods.includes(rawPeriod as Period)) throw new ValidationException("Choose a report period.");
  const period = rawPeriod as Period;
  const employeeId = req.query.employeeId;
  if (employeeId !== undefined && (typeof employeeId !== "string" || !isValidObjectId(employeeId))) {
    throw new ValidationException("Choose a valid employee.");
  }
  const now = new Date();
  const organization = await OrganizationModel.findById(organizationId).select("timezone").lean();
  const timeZone = organization?.timezone || "UTC";
  const today = reportDay(now, timeZone);
  const anchor = typeof req.query.date === "string" ? req.query.date : today;
  const { from, to } = reportPeriod(anchor, period, today);
  const start = reportMidnight(from, timeZone);
  const end = reportMidnight(nextReportDay(to), timeZone);
  const timestampRange = { $gte: start, $lt: end };
  const scope = { organizationId, isDeleted: { $ne: true } };

  const people = await EmployeeModel.find({ ...scope, ...(employeeId && { _id: employeeId }) })
    .select("firstName lastName employeeCode employmentStatus").sort({ firstName: 1, lastName: 1 }).lean();
  if (employeeId && !people.length) throw new ObjectNotFoundException("Employee");
  const ids = people.map((person) => String(person._id));
  const [attendance, sessions, activity, columns] = await Promise.all([
    AttendanceModel.find({
      ...scope, employeeId: { $in: ids },
      $or: [{ workDate: { $gte: from, $lte: to } }, { checkOutAt: timestampRange, standupResult: { $exists: true } }],
    }).select("employeeId workDate checkInAt checkOutAt status standup standupResult").lean(),
    TaskTimeSessionModel.find({
      ...scope, employeeId: { $in: ids }, startedAt: { $lt: end },
      $or: [{ endedAt: { $gt: start } }, { endedAt: { $exists: false } }],
    }).select("employeeId taskId startedAt endedAt stopReason").lean(),
    ProjectActivityModel.find({
      ...scope, actorEmployeeId: { $in: ids }, createdAt: timestampRange, taskId: { $exists: true },
      action: { $in: ["task.status_changed", "task.timer_started", "task.timer_paused", "task.timer_auto_paused"] },
      "changes.reason": { $ne: "column_archived" },
    }).select("actorEmployeeId taskId action changes").lean(),
    WorkflowStatusModel.find({ organizationId, category: { $in: ["done", "paused"] } }).select("category").lean(),
  ]);

  const columnCategory = new Map(columns.map((column) => [String(column._id), column.category]));
  const byEmployee = new Map(people.map((person) => [String(person._id), {
    id: String(person._id),
    name: `${person.firstName} ${person.lastName}`.trim(),
    code: person.employeeCode,
    status: person.employmentStatus,
    days: new Set<string>(),
    attendanceSessions: 0,
    attendanceSeconds: 0,
    flaggedSessions: 0,
    standups: 0,
    blockers: 0,
    tasks: new Map<string, TaskWork>(),
  }]));
  const taskFor = (person: NonNullable<ReturnType<typeof byEmployee.get>>, id: string) => {
    let task = person.tasks.get(id);
    if (!task) {
      task = { id, trackedSeconds: 0, timerSessions: 0, worked: false, completed: false, paused: false, planned: false };
      person.tasks.set(id, task);
    }
    return task;
  };
  const mark = (person: NonNullable<ReturnType<typeof byEmployee.get>>, snapshots: StandupTaskSnapshot[], kind: "planned" | "completed" | "paused") => {
    for (const snapshot of snapshots) {
      const task = taskFor(person, snapshot.id);
      task.key ||= snapshot.key;
      task.title ||= snapshot.title;
      task[kind] = true;
      if (kind !== "planned") task.worked = true;
    }
  };

  for (const row of attendance) {
    const person = byEmployee.get(String(row.employeeId));
    if (!person) continue;
    if (row.workDate >= from && row.workDate <= to) {
      person.days.add(row.workDate);
      person.attendanceSessions += 1;
      if (row.checkOutAt) person.attendanceSeconds += secondsBetween(+row.checkInAt, +row.checkOutAt);
      if (row.status === "flagged") person.flaggedSessions += 1;
      if (row.standup) {
        person.standups += 1;
        if (row.standup.blocker?.text) person.blockers += 1;
        mark(person, row.standup.planned || [], "planned");
      }
    }
    if (row.standupResult && row.checkOutAt && row.checkOutAt >= start && row.checkOutAt < end) {
      mark(person, [...(row.standupResult.completed || []), ...(row.standupResult.additional || [])], "completed");
      mark(person, row.standupResult.paused || [], "paused");
    }
  }
  for (const row of uniqueTaskSessions(sessions)) {
    const person = byEmployee.get(String(row.employeeId));
    if (!person) continue;
    const intervalStart = Math.max(+row.startedAt, +start);
    const intervalEnd = Math.min(+(row.endedAt || now), +now, +end);
    if (intervalEnd < intervalStart) continue;
    const task = taskFor(person, String(row.taskId));
    task.trackedSeconds += taskSessionSeconds(row, start, end, now);
    task.timerSessions += 1;
    task.worked = true;
    if (row.endedAt && row.endedAt >= start && row.endedAt < end) {
      if (row.stopReason === "auto_done") task.completed = true;
      if (row.stopReason === "auto_pause" || row.stopReason === "pause" || row.stopReason === "checkout") task.paused = true;
    }
  }
  for (const row of activity) {
    const person = byEmployee.get(String(row.actorEmployeeId));
    if (!person || !row.taskId) continue;
    const task = taskFor(person, String(row.taskId));
    task.worked = true;
    if (row.action === "task.timer_paused" || row.action === "task.timer_auto_paused") task.paused = true;
    if (row.action === "task.status_changed") {
      const category = row.changes?.toCategory || columnCategory.get(String(row.changes?.toStatusId));
      if (category === "done") task.completed = true;
      if (category === "paused") task.paused = true;
    }
  }

  const taskIds = [...new Set([...byEmployee.values()].flatMap((person) => [...person.tasks.keys()]))].filter((id) => isValidObjectId(id));
  const taskDetails = await ProjectTaskModel.find({ organizationId, _id: { $in: taskIds } }).select("key title projectId").lean();
  const projects = await ProjectModel.find({ organizationId, _id: { $in: [...new Set(taskDetails.map((task) => task.projectId))] } }).select("name").lean();
  const taskDetailsById = new Map(taskDetails.map((task) => [String(task._id), task]));
  const projectNames = new Map(projects.map((project) => [String(project._id), project.name]));

  const rows = [...byEmployee.values()].map(({ days, tasks, ...person }) => {
    const detail = [...tasks.values()].map((task) => {
      const metadata = taskDetailsById.get(task.id);
      return {
        ...task,
        key: metadata?.key || task.key,
        title: metadata?.title || task.title || "Unavailable task",
        project: projectNames.get(String(metadata?.projectId || "")),
      };
    }).sort((a, b) => b.trackedSeconds - a.trackedSeconds || (a.key || a.title).localeCompare(b.key || b.title));
    return {
      ...person,
      attendanceDays: days.size,
      trackedSeconds: detail.reduce((sum, task) => sum + task.trackedSeconds, 0),
      workedTasks: detail.filter((task) => task.worked).length,
      completedTasks: detail.filter((task) => task.completed).length,
      pausedTasks: detail.filter((task) => task.paused).length,
      plannedTasks: detail.filter((task) => task.planned).length,
      timerSessions: detail.reduce((sum, task) => sum + task.timerSessions, 0),
      tasks: detail,
    };
  });
  return sendResponseObject({ res, data: { period, anchor, from, to, timeZone, today, employees: rows } });
}
