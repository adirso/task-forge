import type { ManagementRole } from "@taskforge/contracts";
import type { ProjectEntity, TaskEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";

/**
 * Who takes the task next when One Above All routes its current status, or null when normal routing applies.
 * The manager hands these statuses over itself, so an unchanged assignee must not be told to start.
 */
export async function managedHandOverRole(r: RepositorySet, project: ProjectEntity | null, task: TaskEntity): Promise<ManagementRole | null> {
  const workflow = project?.agentWorkflow;
  if (!project?.managementPolicy || !workflow || project.archivedAt || !task.phaseId) return null;
  const role = task.status === workflow.fixNeeded ? "IMPLEMENTER" : task.status === workflow.reviewHandoff || task.status === workflow.reReview ? "REVIEWER" : null;
  return role && (await r.phases.findActive(project.id))?.id === task.phaseId ? role : null;
}

/** Someone else, or an automation, already told this assignee to start. Remember it so the manager does not do so again. */
export async function recordHandOver(r: RepositorySet, task: TaskEntity, role: ManagementRole, now: string) {
  const assignee = task.assigneeId ? await r.users.findById(task.assigneeId) : null;
  if (assignee?.kind !== "AGENT" || !assignee.webhookUrl) return;
  // A runner ignores the message while the task still has a run, so the manager must repeat it later.
  if ((await r.runs.listForTask(task.id)).some((run) => run.kind !== "PLAN" && (run.status === "PENDING" || run.status === "RUNNING"))) return;
  await r.management.saveDispatch({ taskId: task.id, status: task.status, role, agentId: assignee.id, dispatchedAt: now });
}
