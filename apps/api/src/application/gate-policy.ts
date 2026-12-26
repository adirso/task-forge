import { DEFAULT_AGENT_WORKFLOW, TASK_REVIEW_STATUSES, parseDeliveryMonitorPullRequestUrl, type MergeReadiness, type TaskStatus } from "@taskforge/contracts";
import type { RequestContext } from "./context.js";
import type { ProjectEntity, TaskEntity, TaskFindingEntity, TaskGateEntity } from "./models.js";
import type { GateApprovalPolicy, RepositorySet } from "./repositories.js";
import { VisualProofError, assertVisualProof } from "./visual-proof.js";

export const approvedStatus = (project: ProjectEntity): TaskStatus => project.agentWorkflow?.approved ?? DEFAULT_AGENT_WORKFLOW.approved;
/** Approved work, or work still in review. Anywhere else someone is changing or has dropped the work. */
export const isMergeableStatus = (project: ProjectEntity, status: TaskStatus) => status === approvedStatus(project) || (TASK_REVIEW_STATUSES as readonly string[]).includes(status);

export const approvalPolicy = ({ reviewPolicy }: ProjectEntity, implementationAgentId: string | null): GateApprovalPolicy => ({
  requiredReviewerCount: reviewPolicy.requiredReviewerCount,
  excludedReviewerId: reviewPolicy.requireIndependentReview ? implementationAgentId : null,
  allowedReviewerIds: reviewPolicy.allowedReviewerAgentIds,
});

export const eligibleApprovals = ({ reviewPolicy }: ProjectEntity, gate: TaskGateEntity) => gate.approvals.filter(({ reviewerId }) =>
  (!reviewPolicy.requireIndependentReview || reviewerId !== gate.implementationAgentId)
  && (!reviewPolicy.allowedReviewerAgentIds.length || reviewPolicy.allowedReviewerAgentIds.includes(reviewerId)));

/** The agent that published this exact commit from an implementation or fix run. */
export async function findImplementation(r: RepositorySet, taskId: string, headSha: string) {
  const handoff = await r.handoffs.findPublishedByTaskHead(taskId, headSha);
  const run = handoff ? await r.runs.findById(handoff.runId) : null;
  const agent = run?.executedById ? await r.users.findById(run.executedById) : null;
  return { runId: handoff?.runId ?? null, agentId: agent?.kind === "AGENT" ? agent.id : null };
}

/** Serious findings nobody has settled. A finding sent back for a fix is settled once a fix was published after it. */
export async function blockingFindings(r: RepositorySet, taskId: string, headSha: string): Promise<TaskFindingEntity[]> {
  const serious = (await r.findings.listForTask(taskId)).filter((finding) => ["P0", "P1", "P2"].includes(finding.severity) && ["OPEN", "FIX_NEEDED", "DEFERRED", "ESCALATED"].includes(finding.disposition));
  if (!serious.some((finding) => finding.disposition === "FIX_NEEDED")) return serious;
  const published = await r.handoffs.findPublishedByTaskHead(taskId, headSha);
  return serious.filter((finding) => finding.disposition !== "FIX_NEEDED" || !published || !(published.updatedAt > finding.updatedAt));
}

/** Why the project's review policy does not let this agent approve the commit, or null when it does. */
export async function reviewerRefusal(r: RepositorySet, project: ProjectEntity, taskId: string, reviewerId: string, implementationAgentId: string | null): Promise<string | null> {
  const { requireIndependentReview, allowedReviewerAgentIds } = project.reviewPolicy;
  if (requireIndependentReview && (!implementationAgentId || implementationAgentId === reviewerId || await implementedEscalatedTask(r, taskId, reviewerId))) return "The implementing agent cannot approve its own work";
  if (allowedReviewerAgentIds.length && !allowedReviewerAgentIds.includes(reviewerId)) return "This agent is not allowed by the project review policy";
  return null;
}

/** Escalation hands the branch to a second implementer, but the first one's commits are still in the head. */
async function implementedEscalatedTask(r: RepositorySet, taskId: string, agentId: string) {
  const runs = await r.runs.listForTask(taskId);
  if (!runs.some((run) => run.escalationStatus)) return false;
  for (const run of runs) {
    if (run.executedById === agentId && ["IMPLEMENTATION", "FIX"].includes(run.kind) && (await r.handoffs.findByRun(run.id))?.status === "PUBLISHED") return true;
  }
  return false;
}

/**
 * Moving a task to approved is how a review run says the work is good. Record that for the commit it reviewed: the
 * newest one published before the run began. Without such a commit nothing is recorded and the gate keeps waiting.
 */
export async function recordReviewApproval(r: RepositorySet, context: RequestContext, project: ProjectEntity, task: TaskEntity, now: string) {
  const { actor } = context;
  if (actor.kind !== "AGENT" || !actor.credentialRunId || !actor.tokenScopes?.includes("task:gate:approve")) return;
  const run = await r.runs.findById(actor.credentialRunId);
  if (!run || run.taskId !== task.id || !["REVIEW", "RE_REVIEW"].includes(run.kind)) return;
  const handoff = await r.handoffs.findLatestPublished(task.id);
  if (!handoff?.headSha || handoff.pullRequestUrl !== task.pullRequestUrl || handoff.updatedAt > run.createdAt) return;
  const { headSha } = handoff;
  const implementation = await findImplementation(r, task.id, headSha);
  if (await reviewerRefusal(r, project, task.id, actor.userId, implementation.agentId) || (await blockingFindings(r, task.id, headSha)).length) return;
  await r.gates.addApproval(task.id, headSha, actor.userId, now);
  await r.gates.settleApproval(task.id, headSha, approvalPolicy(project, implementation.agentId), now);
  await r.activity.record({ projectId: project.id, taskId: task.id, actorId: actor.userId, action: "task.gate_approved", metadata: { headSha, reviewRunId: run.id, implementationRunId: implementation.runId } });
}

export async function missingArtifacts(r: RepositorySet, gate: TaskGateEntity) {
  const required = gate.requiredArtifactTypes ?? [];
  if (!required.length) return [];
  const present = new Set((await r.artifacts.listForTask(gate.taskId, gate.headSha)).map((artifact) => artifact.type));
  return required.filter((type) => !present.has(type));
}

/** Everything the merge rules need, checked against the current project policy and the evidence for the current head. */
export async function mergeReadiness(r: RepositorySet, project: ProjectEntity, task: TaskEntity, gate: TaskGateEntity): Promise<MergeReadiness> {
  const { requireIndependentReview, requiredReviewerCount } = project.reviewPolicy;
  const status = (name: string) => gate.checks.find((check) => check.name === name && check.headSha === gate.headSha)?.status ?? "PENDING";
  const approvalCount = eligibleApprovals(project, gate).length;
  const blockers: string[] = [];

  if (project.archivedAt) blockers.push("The project is archived");
  if (task.pullRequestState === "MERGED") blockers.push("The pull request is already merged");
  else if (task.pullRequestState === "CLOSED") blockers.push("The pull request is closed");
  if (!isMergeableStatus(project, task.status)) blockers.push("The task must be approved or in review");
  if (gate.pullRequestUrl && gate.pullRequestUrl !== canonicalPullRequest(task.pullRequestUrl)) blockers.push("The task now shows a different pull request, so its CI results are still needed");
  if (task.pullRequestUrl && project.repoUrl && !inRepository(task.pullRequestUrl, project.repoUrl)) blockers.push("The pull request is not in this project's repository");
  if (requireIndependentReview && !gate.implementationAgentId) blockers.push("Independent review needs a published agent handoff for this commit");
  if (approvalCount < requiredReviewerCount) blockers.push(`The review policy requires ${requiredReviewerCount} eligible agent approval(s) for this commit; it has ${approvalCount}`);
  const findings = await blockingFindings(r, task.id, gate.headSha);
  if (findings.length) blockers.push(`Unresolved review findings: ${findings.map((finding) => finding.title).join("; ")}`);
  const artifacts = await missingArtifacts(r, gate);
  if (artifacts.length) blockers.push(`Required run artifacts are missing for this commit: ${artifacts.join(", ")}`);
  try { await assertVisualProof(r, task.id, gate.headSha); }
  catch (error) { if (!(error instanceof VisualProofError)) throw error; blockers.push(error.message); }

  return {
    blockers,
    failingChecks: gate.requiredChecks.filter((name) => status(name) === "FAIL"),
    pendingChecks: gate.requiredChecks.filter((name) => status(name) === "PENDING"),
    approvalCount,
    requiredApprovalCount: requiredReviewerCount,
  };
}

/** The same pull request can be written with a trailing slash or a sub-page. */
export const canonicalPullRequest = (url: string | null) => url ? parseDeliveryMonitorPullRequestUrl(url)?.url ?? url : null;

function inRepository(pullRequestUrl: string, repoUrl: string) {
  const pullRequest = parseDeliveryMonitorPullRequestUrl(pullRequestUrl);
  const repository = /github\.com[/:]([^/]+)\/([^/?#]+?)(?:\.git)?\/?(?:[?#].*)?$/i.exec(repoUrl.trim());
  // Only GitHub addresses can be compared; the Merge Worker refuses every other pull request itself.
  if (!pullRequest || !repository) return true;
  return `${pullRequest.owner}/${pullRequest.repository}`.toLowerCase() === `${repository[1]}/${repository[2]}`.toLowerCase();
}
