import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function load(path, options = {}) {
  const scope = { exports: {}, ...options };
  const source = readFileSync(new URL(`../src/${path}.ts`, import.meta.url), "utf8");
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, scope);
  return scope.exports;
}

const dates = load("AttendanceModule/utils/taskActivityReport");
const employeeId = "employee", organizationId = "company", projectId = "project";
const at = (date) => new Date(date);
const columns = ["todo", "in_progress", "paused", "done"].map((category) => ({ _id: category, category, name: category }));
const task = (id, category, extra = {}) => ({ _id: id, projectId, workflowStatusId: category, key: id,
  assigneeEmployeeIds: [employeeId], createdAt: at("2026-11-15T00:00:00Z"), ...extra });
const tasks = [
  task("previous-pause", "paused", { dueDate: at("2026-11-22"), autoPausedAt: at("2026-11-30T18:40:00Z") }),
  task("month-pause", "paused", { dueDate: at("2026-11-23"), timeStoppedAt: at("2026-11-30T19:10:00Z") }),
  task("moved-to-pause", "paused"),
  task("month-overdue", "todo", { dueDate: at("2026-12-01") }),
  task("today-due", "in_progress", { dueDate: at("2026-12-02") }),
  task("month-done", "done", { completedAt: at("2026-11-30T20:00:00Z") }),
  task("previous-done", "done", { completedAt: at("2026-11-30T18:15:00Z") }),
  task("next-month", "todo", { dueDate: at("2027-01-05") }),
];
const sessions = [
  { taskId: "previous-pause", startedAt: at("2026-11-30T18:10:00Z"), endedAt: at("2026-11-30T18:40:00Z") },
  { taskId: "month-pause", startedAt: at("2026-11-30T18:50:00Z"), endedAt: at("2026-11-30T19:10:00Z") },
  { taskId: "today-due", startedAt: at("2026-12-02T04:00:00Z"), endedAt: at("2026-12-02T04:01:00Z") },
];
const find = (rows) => ({ select() { return this; }, sort() { return this; }, lean: async () => rows });
const models = {
  Project: { find: () => find([{ _id: projectId }]) },
  ProjectMember: { distinct: async () => [projectId] },
  ProjectTask: { find: () => find(tasks) },
  WorkflowStatus: { find: () => find(columns) },
  ProjectReminder: { find: () => find([]) },
  ProjectActivity: { distinct: async (_field, query) => at("2026-12-01T04:00:00Z") >= query.createdAt.$gte ? ["moved-to-pause"] : [] },
  TaskTimeSession: { find: (query) => find(sessions.filter((row) => row.startedAt < query.startedAt.$lt && row.endedAt > query.$or[0].endedAt.$gt)) },
};
const { dailyWorkspace } = load("ProjectModule/controllers/DailyWorkspaceController", {
  Date: class extends Date { constructor(...args) { super(...(args.length ? args : ["2026-12-02T08:00:00Z"])); } },
  require(path) {
    if (path.endsWith("/taskActivityReport")) return dates;
    if (path.endsWith("/taskTimeTotals")) return { recordedTaskSecondsById: async () => new Map() };
    if (path.endsWith("/utils")) return { ValidationException: Error, sendResponseObject: ({ data }) => data };
    return { __esModule: true, default: models[path.split("/").at(-1)] };
  },
});
const read = (period) => dailyWorkspace({ auth: { organizationId, employeeId }, query: { timezone: "Asia/Karachi", period } }, {});
const visible = (workspace) => Array.from(workspace.tasks.filter((row) => row.inPeriod), (row) => row.id).sort();

test("the monthly workspace scopes dashboard counters and clips work at local month boundaries", async () => {
  const data = await read("month");
  assert.deepEqual(visible(data), ["month-done", "month-overdue", "month-pause", "moved-to-pause", "today-due"]);
  assert.equal(data.stats.assigned, 5);
  assert.equal(data.stats.paused, 2);
  assert.equal(data.stats.inProgress, 1);
  assert.equal(data.stats.due, 2);
  assert.equal(data.stats.overdue, 1);
  assert.equal(data.stats.completed, 1);
  assert.equal(data.stats.workedOn, 2);
  assert.equal(data.stats.trackedSeconds, 660);
});

test("today and all time use their own counts while keeping the monthly calendar available", async () => {
  const today = await read("today");
  assert.deepEqual(visible(today), ["today-due"]);
  assert.equal(today.stats.trackedSeconds, 60);
  assert.ok(today.tasks.some((row) => row.id === "month-done"));
  const all = await read("all");
  assert.equal(all.stats.assigned, 8);
  assert.equal(all.stats.paused, 3);
  assert.equal(all.stats.completed, 2);
  assert.equal(all.stats.trackedSeconds, 3060);
});
