import type { ManagementStatus, Phase, Project, Task } from "@taskforge/contracts";

export const MANAGEMENT_STATE_LABELS: Record<ManagementStatus["state"], string> = { RUNNING: "Running", NEEDS_ATTENTION: "Needs attention", NOT_CONNECTED: "Not connected" };

/** Whether One Above All works on this task: in the active phase, not with a person, and not waiting for a merge. */
export function isManagedTask(project: Pick<Project, "managementPolicy" | "agentWorkflow" | "archivedAt">, phases: Array<Pick<Phase, "id" | "isActive">>, task: Pick<Task, "phaseId" | "status" | "assignee">): boolean {
  if (!project.managementPolicy || !project.agentWorkflow || project.archivedAt || task.assignee?.kind === "HUMAN") return false;
  if (!phases.some((phase) => phase.isActive && phase.id === task.phaseId)) return false;
  const { approved, ...working } = project.agentWorkflow;
  return task.status !== approved && (task.status === "BACKLOG" || Object.values(working).includes(task.status));
}
