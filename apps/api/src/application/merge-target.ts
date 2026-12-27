import { phaseBranchName } from "@taskforge/contracts";
import type { ProjectEntity, TaskEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";

export async function mergeBase(r: RepositorySet, project: ProjectEntity, task: TaskEntity, record = false) {
  if (project.mergeTarget !== "phase") return "main";
  const phase = task.phaseId ? await r.phases.findById(task.phaseId) : await r.phases.findActive(project.id);
  if (!phase || phase.projectId !== project.id || !phase.isActive) return null;
  const branch = phase.branchName ?? phaseBranchName(project.key, phase.number);
  if (record && !phase.branchName) await r.phases.update(phase.id, { branchName: branch });
  return branch;
}
