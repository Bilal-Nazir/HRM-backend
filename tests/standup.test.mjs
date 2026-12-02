import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const compile = (path) => ts.transpileModule(
  readFileSync(new URL(path, import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
).outputText;
const reportDates = { exports: {} };
runInNewContext(compile("../src/AttendanceModule/utils/taskActivityReport.ts"), reportDates);

// In Karachi, today begins at 19:00 UTC on the previous calendar date.
const now = "2026-11-30T05:00:00Z";
const beforeToday = new Date("2026-11-29T18:59:59Z");
const today = new Date("2026-11-29T19:00:00Z");

const id = (value) => value.toString(16).padStart(24, "0");
const auth = { organizationId: "org", employeeId: "employee" };
const columns = [
  { _id: id(1), name: "Ideas", category: "todo" },
  { _id: id(2), name: "Quality review", category: "in_progress" },
  { _id: id(3), name: "Waiting on client", category: "paused" },
  { _id: id(4), name: "Released", category: "done" },
  { _id: id(5), name: "Archived", category: "todo", isArchived: true },
].map((column) => ({ organizationId: "org", projectId: "project", ...column }));
const tasks = columns.map((column, index) => ({
  _id: id(10 + index), organizationId: "org", projectId: "project",
  assigneeEmployeeIds: ["employee"], workflowStatusId: column._id,
  key: `APP-${index + 1}`, title: `Task ${index + 1}`,
}));
tasks.push({ ...tasks[0], _id: id(20), assigneeEmployeeIds: ["coworker"] });
tasks.push({ ...tasks[0], _id: id(21), organizationId: "other-org" });
tasks.push({ ...tasks[0], _id: id(22), projectId: "other-project" });
tasks[2].timeStoppedAt = today;
tasks[3].completedAt = today;
tasks.push({ ...tasks[3], _id: id(23), key: "APP-6", completedAt: beforeToday, timeStoppedAt: today, updatedAt: today });
tasks.push({ ...tasks[2], _id: id(24), key: "APP-7", timeStoppedAt: beforeToday, updatedAt: today });
tasks.push({ ...tasks[2], _id: id(25), key: "APP-8", timeStoppedAt: undefined });
tasks.push({ ...tasks[2], _id: id(26), key: "APP-9", timeStoppedAt: undefined });
tasks.push({ ...tasks[2], _id: id(27), key: "APP-10", autoPaused: true, timeStoppedAt: undefined });

function matches(row, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === "$or") return value.some((branch) => matches(row, branch));
    const field = key.split(".").reduce((current, part) => current?.[part], row);
    if (value?.$in) return value.$in.includes(field);
    if (value && "$ne" in Object(value)) return field !== value.$ne;
    if (value?.$exists !== undefined) return (field !== undefined) === value.$exists;
    if (value?.$gte) return field >= value.$gte && field < value.$lt;
    if (value?.$gt) return field > value.$gt;
    if (value?.$lt) return field < value.$lt;
    return Array.isArray(field) ? field.includes(value) : field === value;
  });
}

const model = (rows) => ({
  find: (filter) => {
    const query = { select: () => query, sort: () => query, lean: async () => rows.filter((row) => matches(row, filter)) };
    return query;
  },
  distinct: async (key, filter) => rows.filter((row) => matches(row, filter)).map((row) => row[key]),
});
const models = {
  Organization: { findById: () => ({ select: async () => ({ timezone: "Asia/Karachi" }) }) },
  ProjectTask: model(tasks),
  WorkflowStatus: model(columns),
  ProjectMember: model([{ ...auth, projectId: "project", status: "active" }]),
  TaskTimeSession: model([
    { ...auth, projectId: "project", taskId: id(27), startedAt: beforeToday, endedAt: new Date(+today + 45000) },
    { ...auth, employeeId: "coworker", projectId: "project", taskId: id(26), startedAt: today, endedAt: new Date(+today + 60000) },
  ]),
  ProjectActivity: model([
    { ...auth, projectId: "project", taskId: id(25), action: "task.status_changed", createdAt: today, changes: { toStatusId: id(3) } },
    { ...auth, projectId: "project", taskId: id(26), action: "task.status_changed", createdAt: beforeToday, changes: { toStatusId: id(3) } },
  ]),
};
const scope = { exports: {}, Date: class extends Date {
  constructor() { super(now); }
}, require(path) {
  if (path === "mongoose") return { isValidObjectId: (value) => /^[\da-f]{24}$/i.test(value) };
  if (path.endsWith("/utils")) return { ValidationException: Error, sendResponseObject: ({ data }) => data };
  if (path.endsWith("/taskActivityReport")) return reportDates.exports;
  return { __esModule: true, default: models[path.split("/").at(-1)] };
} };
runInNewContext(compile("../src/AttendanceModule/controllers/StandupController.ts"), scope);
const { standupTaskOptions, checkInStandup, checkOutStandup } = scope.exports;

test("stand-up options use custom column categories and are scoped to the employee's assigned projects", async () => {
  const checkIn = await standupTaskOptions({ auth, query: { stage: "check-in" } }, {});
  const checkOut = await standupTaskOptions({ auth, query: { stage: "check-out" } }, {});
  assert.deepEqual(Array.from(checkIn.tasks, ({ key, column }) => [key, column]), [["APP-1", "Ideas"], ["APP-2", "Quality review"]]);
  assert.deepEqual(Array.from(checkOut.tasks, ({ key, column }) => [key, column]), [["APP-3", "Waiting on client"], ["APP-4", "Released"], ["APP-8", "Waiting on client"], ["APP-10", "Waiting on client"]]);
  assert.equal(checkOut.tasks.find((task) => task.key === "APP-10").trackedSeconds, 45);
  await assert.rejects(checkInStandup({ auth, body: { standup: { planned: [id(12)], hasBlocker: false } } }, true), /To do or In progress/);
  await assert.rejects(checkInStandup({ auth, body: { standup: { planned: [id(20)], hasBlocker: false } } }, true), /assigned tasks/);
});

test("checkout records Paused and Done selections separately and preserves unreported plans", async () => {
  const plan = await checkInStandup({ auth, body: { standup: { planned: [id(10)], hasBlocker: false } } }, true);
  assert.equal(plan.planned[0].key, "APP-1");
  assert.equal(plan.yesterday, undefined);
  const result = await checkOutStandup({ auth, body: { standup: { workedOn: [id(12), id(13)] } } }, plan);
  assert.deepEqual(Array.from(result.completed, ({ key }) => key), ["APP-4"]);
  assert.deepEqual(Array.from(result.paused, ({ key }) => key), ["APP-3"]);
  assert.deepEqual(Array.from(result.pending, ({ key }) => key), ["APP-1"]);
  await assert.rejects(checkOutStandup({ auth, body: { standup: { workedOn: [id(10)] } } }, plan), /completed today/);
});

test("checkout rejects earlier Done and Paused tasks even if they were edited today", async () => {
  for (const staleTaskId of [id(23), id(24), id(26)]) {
    await assert.rejects(checkOutStandup({ auth, body: { standup: { workedOn: [staleTaskId] } } }, { planned: [] }), /completed today/);
  }
  const result = await checkOutStandup({ auth, body: { standup: { workedOn: [id(25)] } } }, { planned: [] });
  assert.deepEqual(Array.from(result.paused, ({ key }) => key), ["APP-8"]);
  const timed = await checkOutStandup({ auth, body: { standup: { workedOn: [id(27)] } } }, { planned: [] });
  assert.equal(timed.paused[0].trackedSeconds, 45);
});
