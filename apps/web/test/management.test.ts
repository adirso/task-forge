import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_AGENT_WORKFLOW } from "@taskforge/contracts";
import { isManagedTask } from "../src/lib/management.ts";

test("only tasks One Above All can work on count as managed", () => {
  const project = { managementPolicy: { managerAgentId: "m", implementerAgentId: "i", reviewerAgentId: "r", maxActiveTasks: 1 }, agentWorkflow: DEFAULT_AGENT_WORKFLOW, archivedAt: null };
  const phases = [{ id: "now", isActive: true }, { id: "later", isActive: false }];
  const task = { phaseId: "now", status: "BACKLOG", assignee: null } as Parameters<typeof isManagedTask>[2];
  for (const status of ["BACKLOG", "TODO", "IN_PROGRESS", "FIX_NEEDED"] as const) assert.equal(isManagedTask(project, phases, { ...task, status }), true, status);
  for (const status of ["REFINING", "APPROVED", "DONE", "CANCELLED"] as const) assert.equal(isManagedTask(project, phases, { ...task, status }), false, status);
  assert.equal(isManagedTask(project, phases, { ...task, phaseId: "later" }), false);
  assert.equal(isManagedTask(project, phases, { ...task, phaseId: null }), false);
  assert.equal(isManagedTask(project, phases, { ...task, assignee: { kind: "HUMAN" } as never }), false);
  assert.equal(isManagedTask({ ...project, managementPolicy: null }, phases, task), false);
  assert.equal(isManagedTask({ ...project, archivedAt: "2026-01-01" }, phases, task), false);
});
