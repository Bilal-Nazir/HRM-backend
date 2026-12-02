import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const compile = (path) => ts.transpileModule(
  readFileSync(new URL(path, import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
).outputText;
const dates = { exports: {} };
runInNewContext(compile("../src/AttendanceModule/utils/taskActivityReport.ts"), dates);

const id = (number) => number.toString(16).padStart(24, "0");
const employeeId = id(1), colleague = id(2), taskId = id(3), projectId = id(4), doneColumn = id(5);
const manualTaskId = id(10), automaticTaskId = id(11);
const organizationId = id(6), otherOrganizationId = id(7);
const at = (value) => new Date(value);
const freeze = "2026-11-30T09:00:00Z";
const series = {
  Employee: [
    { organizationId, _id: employeeId, firstName: "Work", lastName: "Employee", employeeCode: "WORK-001" },
    { organizationId, _id: colleague, firstName: "A", lastName: "Colleague", employeeCode: "WORK-002" },
    { organizationId: otherOrganizationId, _id: id(8), firstName: "Another", lastName: "Company" },
  ],
  Attendance: [
    { organizationId, employeeId, workDate: "2026-11-30", checkInAt: at("2026-11-29T21:00:00Z"), checkOutAt: at("2026-11-29T22:00:00Z"), status: "flagged", standup: { planned: [{ id: taskId }], blocker: { text: "Waiting for review" } }, standupResult: { completed: [{ id: taskId }] } },
    { organizationId, employeeId, workDate: "2026-11-30", checkInAt: at("2026-11-29T23:00:00Z"), checkOutAt: at("2026-11-30T00:00:00Z"), status: "completed" },
  ],
  TaskTimeSession: [
    { organizationId, employeeId, taskId, startedAt: at("2026-11-29T18:45:00Z"), endedAt: at("2026-11-29T19:15:00Z") },
    { organizationId, employeeId, taskId, startedAt: at("2026-11-29T18:00:00Z"), endedAt: at("2026-11-29T18:30:00Z") },
    { organizationId, employeeId: colleague, taskId: manualTaskId, startedAt: at("2026-11-30T06:00:00Z") },
    { organizationId, employeeId: colleague, taskId: manualTaskId, startedAt: at("2026-11-30T06:00:00Z"), endedAt: at("2026-11-30T06:00:25Z"), stopReason: "pause" },
    { organizationId, employeeId: colleague, taskId: automaticTaskId, startedAt: at("2026-11-30T07:00:00Z"), endedAt: at("2026-11-30T08:00:00Z"), stopReason: "auto_pause" },
  ],
  ProjectActivity: [
    { organizationId, actorEmployeeId: employeeId, taskId, action: "task.status_changed", createdAt: at("2026-11-29T19:15:00Z"), changes: { toStatusId: doneColumn } },
    { organizationId, actorEmployeeId: employeeId, taskId: id(9), action: "task.status_changed", createdAt: at("2026-11-29T19:15:00Z"), changes: { toStatusId: doneColumn, reason: "column_archived" } },
  ],
  WorkflowStatus: [{ organizationId, _id: doneColumn, category: "done" }],
  ProjectTask: [{ organizationId, _id: taskId, key: "APP-123", title: "Tracked task", projectId }],
  Project: [{ organizationId, _id: projectId, name: "Workspace" }],
};

function matches(row, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((branch) => matches(row, branch));
    const value = key.split(".").reduce((part, field) => part?.[field], row);
    if (typeof expected !== "object") return value === expected;
    return Object.entries(expected).every(([operator, operand]) => {
      if (operator === "$in") return operand.includes(value);
      if (operator === "$exists") return (value !== undefined) === operand;
      if (operator === "$ne") return value !== operand;
      if (operator === "$gte") return value >= operand;
      if (operator === "$lte") return value <= operand;
      if (operator === "$gt") return value > operand;
      if (operator === "$lt") return value < operand;
      assert.fail(`Unexpected operator ${operator}`);
    });
  });
}
const query = (rows) => ({ select() { return this; }, sort() { return this; }, async lean() { return rows; } });
const models = Object.fromEntries(Object.entries(series).map(([name, rows]) => [name, { find: (filter) => query(rows.filter((row) => matches(row, filter))) }]));
models.Organization = { findById: () => query({ timezone: "Asia/Karachi" }) };

const scope = { exports: {}, Date: class extends Date {
  constructor(...args) { super(...(args.length ? args : [freeze])); }
}, require(path) {
  if (path === "mongoose") return { isValidObjectId: (value) => /^[0-9a-f]{24}$/i.test(value) };
  if (path.endsWith("/utils")) return { ObjectNotFoundException: Error, ValidationException: Error, sendResponseObject: ({ data }) => data };
  if (path.endsWith("/taskActivityReport")) return dates.exports;
  return { __esModule: true, default: models[path.split("/").at(-1)] };
} };
runInNewContext(compile("../src/AttendanceModule/controllers/PerformanceReportController.ts"), scope);
const report = (query) => scope.exports.performanceReport({ auth: { organizationId }, query }, {});

test("performance reports use company midnight, clip timer overlaps, and deduplicate task outcomes", async () => {
  const data = await report({ period: "daily" });
  assert.equal(data.from, "2026-11-30");
  assert.equal(data.to, "2026-11-30");
  assert.equal(data.employees.length, 2);
  const row = data.employees.find((person) => person.id === employeeId);
  assert.equal(row.attendanceDays, 1);
  assert.equal(row.attendanceSessions, 2);
  assert.equal(row.attendanceSeconds, 7200);
  assert.equal(row.flaggedSessions, 1);
  assert.equal(row.trackedSeconds, 900);
  assert.equal(row.completedTasks, 1);
  assert.equal(row.plannedTasks, 1);
  assert.equal(row.blockers, 1);
  assert.equal(row.workedTasks, 1);
  assert.equal(row.tasks[0].project, "Workspace");
  assert.equal(row.tasks[0].key, "APP-123");
});

test("weekly through annual periods support historical dates and individual reports", async () => {
  for (const [period, from, to] of [
    ["weekly", "2026-08-10", "2026-08-16"],
    ["monthly", "2026-08-01", "2026-08-31"],
    ["quarterly", "2026-07-01", "2026-09-30"],
    ["yearly", "2026-01-01", "2026-11-30"],
  ]) {
    const data = await report({ period, date: "2026-08-12", employeeId });
    assert.equal(data.from, from);
    assert.equal(data.to, to);
    assert.equal(data.employees.length, 1);
    assert.equal(data.employees[0].id, employeeId);
  }
  await assert.rejects(report({ employeeId: id(8) }), /Employee/);
  await assert.rejects(report({ date: "2026-02-30" }), /valid report date/);
});

test("manual and automatic pauses count as worked and retain elapsed time once", async () => {
  const { employees: [row] } = await report({ period: "daily", employeeId: colleague });
  assert.equal(row.trackedSeconds, 3625);
  assert.equal(row.workedTasks, 2);
  assert.equal(row.pausedTasks, 2);
  assert.equal(row.completedTasks, 0);
  assert.equal(row.timerSessions, 2);
});
