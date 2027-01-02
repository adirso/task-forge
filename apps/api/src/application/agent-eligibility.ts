import { chooseReviewer, providerPolicyEnabled } from "./review-provider.js";
import type { ProjectEntity, TaskEntity, UserEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";

/** The project's repository in the form capability profiles are compared with, or null when it has none. */
export const projectRepository = (project: ProjectEntity) => project.repoUrl ? normalizeRepository(project.repoUrl) : null;

/** Whether an agent's capability profile lets TaskForge pick it for this task by itself. */
export function acceptsTask(agent: UserEntity, task: TaskEntity, repository: string, requiredSkills: string[], assignedTasks: number, now: string) {
  const profile = agent.capabilityProfile;
  return supportsTask(agent, task, repository, requiredSkills) && !!profile
    && (!agent.cooldownUntil || agent.cooldownUntil <= now)
    && profile.availability === "AVAILABLE" && profile.health === "HEALTHY"
    && assignedTasks < profile.maxConcurrency;
}

export function supportsTask(agent: UserEntity, task: TaskEntity, repository: string, requiredSkills: string[]) {
  const profile = agent.capabilityProfile;
  if (agent.kind !== "AGENT" || !profile) return false;
  const allowedRepositories = profile.repositories.map(normalizeRepository);
  return profile.taskTypes.includes(task.type)
    && (allowedRepositories.includes("*") || allowedRepositories.includes(repository))
    && requiredSkills.every((skill) => profile.skills.includes(skill));
}

/** Least busy first, then by name, so the same situation always picks the same agent. */
export function byWorkload(counts: ReadonlyMap<string, number>) {
  return (left: UserEntity, right: UserEntity) => (counts.get(left.id) ?? 0) - (counts.get(right.id) ?? 0) || stableCompare(left.name, right.name) || stableCompare(left.id, right.id);
}

const WRITES_CODE = ["IMPLEMENTATION", "FIX"];

/**
 * Another agent that may take over a run whose provider hit a limit, or null when it has to wait.
 * Nobody may end up reviewing their own work, so reviewers never take over code and authors never take over a review.
 */
export async function findSubstitute(r: RepositorySet, project: ProjectEntity, task: TaskEntity, kind: string, agentId: string, now: string): Promise<(UserEntity & { providerFallback?: boolean }) | null> {
  const repository = projectRepository(project);
  if (!repository) return null;
  const runs = (await r.runs.listForTask(task.id)).filter(run => run.kind !== "PLAN");
  const writes = WRITES_CODE.includes(kind);
  const allowedReviewers = project.reviewPolicy.allowedReviewerAgentIds;
  const conflicted = new Set(runs.filter((run) => WRITES_CODE.includes(run.kind) !== writes).flatMap((run) => [run.executedById, run.movedFromAgentId]));
  if (writes) for (const id of [...allowedReviewers, project.managementPolicy?.reviewerAgentId]) if (id) conflicted.add(id);
  const members = (await r.memberships.list(project.id)).filter((member) => member.id !== agentId && !conflicted.has(member.id) && (writes || !allowedReviewers.length || allowedReviewers.includes(member.id)));
  const counts = await r.tasks.activeAssignmentCounts(members.map((member) => member.id));
  const reviewers: UserEntity[] = [];
  for (const member of members.filter((candidate) => acceptsTask(candidate, task, repository, [], counts.get(candidate.id) ?? 0, now)).sort(byWorkload(counts))) {
    const webhook = await r.users.getWebhookConfiguration(member.id);
    if (!webhook?.webhookUrl || !webhook.secretCiphertext) continue;
    if (writes || !providerPolicyEnabled(project.reviewPolicy)) return member;
    reviewers.push(member);
  }
  if (reviewers.length) {
    const choice = await chooseReviewer(r, project.id, project.reviewPolicy, runs, reviewers.map(member => member.id));
    if (choice) return { ...reviewers.find(member => member.id === choice.id)!, providerFallback: choice.fallback };
  }
  return null;
}

export function normalizeRepository(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === "*") return "*";
  const ssh = normalized.match(/^git@([^:]+):(.+)$/);
  const withoutProtocol = ssh ? `${ssh[1]}/${ssh[2]}` : normalized.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const withoutCredentials = withoutProtocol.replace(/^[^/@]+@/, "");
  const result = withoutCredentials.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  return result.includes("/") ? result : null;
}

function stableCompare(left: string, right: string) {
  const first = left.toLowerCase();
  const second = right.toLowerCase();
  return first < second ? -1 : first > second ? 1 : 0;
}
