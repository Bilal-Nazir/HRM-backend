import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = ts.transpileModule(
  readFileSync(new URL("../src/ProjectModule/services/taskReminderService.ts", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } },
).outputText;

test("scheduled project reminders alert active members once and link to the selected task", async () => {
  const reminder = {
    _id: "reminder", organizationId: "company", projectId: "project",
    title: "Review task", taskId: "task", scheduledAt: new Date(0), alertPending: true,
  };
  const notices = [];
  const projectScope = { _id: "project", organizationId: "company" };
  const mocks = {
    ProjectReminder: {
      find(filter) {
        assert.ok(filter.scheduledAt.$lte instanceof Date);
        return { sort: () => ({ limit: () => ({ lean: async () => reminder.notifiedAt ? [] : [reminder] }) }) };
      },
      async findOneAndUpdate(filter, update) {
        assert.equal(filter._id, reminder._id);
        assert.equal(filter.notifiedAt.$exists, false);
        if (reminder.notifiedAt) return null;
        Object.assign(reminder, update.$set);
        return reminder;
      },
    },
    Project: { findOne(filter) {
      assert.equal(filter._id, projectScope._id);
      assert.equal(filter.organizationId, projectScope.organizationId);
      return { select: async () => ({ name: "Example" }) };
    } },
    ProjectTask: { findOne(filter) {
      assert.equal(filter.projectId, "project");
      assert.equal(filter.organizationId, "company");
      return { select: async () => ({ id: filter._id }) };
    } },
    ProjectMember: { async distinct(field, filter) {
      assert.equal(field, "employeeId");
      assert.equal(filter.status, "active");
      assert.equal(filter.organizationId, "company");
      return ["employee"];
    } },
  };
  const context = { exports: {}, Date, require(path) {
    if (path.endsWith("/notificationService")) return { notifyEmployees: async (notice) => notices.push(notice) };
    if (path.endsWith("/utils")) return { logger: { error: (message, { error }) => { throw error; } } };
    return { __esModule: true, default: mocks[path.split("/").at(-1)] };
  } };
  runInNewContext(source, context);
  await context.exports.sendScheduledProjectReminders();
  await context.exports.sendScheduledProjectReminders();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].href, "/projects/project/tasks/task");
  assert.equal(notices[0].taskId, "task");
  assert.equal(notices[0].employeeIds[0], "employee");
});
