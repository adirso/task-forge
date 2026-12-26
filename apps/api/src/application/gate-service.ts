import type { MergeFailureReason, MergeQueueItem, MergeReadiness } from "@taskforge/contracts";
import { AutomationEngine, AutomationFailureError } from "./automation-service.js";
import type { RequestContext } from "./context.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import { approvalPolicy, approvedStatus, blockingFindings, canonicalPullRequest, eligibleApprovals, findImplementation, isMergeableStatus, mergeReadiness, missingArtifacts, reviewerRefusal } from "./gate-policy.js";
import type { ProjectEntity, TaskEntity, TaskGateEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";
import type { GateEvidence, MergeResult, TaskGateService } from "./services.js";
import { enqueueTaskStatusWebhook } from "./transition-effects.js";
import { assertVisualProof, withVisualProofRequest } from "./visual-proof.js";

const sha = (value: string) => /^[0-9a-f]{7,64}$/i.test(value);
/** A worker that has not reported within this time is assumed to have stopped, so another attempt may start. */
export const MERGE_ATTEMPT_TIMEOUT_MS = 5 * 60_000;
const NOT_APPROVED = { approvals: [], approvedHeadSha: null, approvedById: null, approvedAt: null };
const NOT_AUTHORIZED = { mergedHeadSha: null, mergedById: null, mergedAt: null, mergeStatus: null, mergeError: null, mergeStartedAt: null, mergeConfirmedAt: null, mergeCommitSha: null };
/** What a gate looks like once a review sends the work back. */
export const CLEARED_GATE = { ...NOT_APPROVED, ...NOT_AUTHORIZED };

const FAILURES: Record<MergeFailureReason, string> = {
  STALE_HEAD: "The pull request received a new commit, so the authorized commit was not merged",
  NOT_MERGEABLE: "GitHub refused to merge the pull request",
  CLOSED: "The pull request was closed on GitHub",
  DRAFT: "The pull request is still a draft on GitHub",
  AUTHENTICATION: "GitHub rejected the Merge Worker's credentials",
  PERMISSION: "The Merge Worker is not allowed to merge this pull request",
  RATE_LIMIT: "GitHub's rate limit was reached",
  NOT_FOUND: "GitHub could not find the pull request, or the Merge Worker cannot see it",
  NETWORK: "GitHub could not be reached or returned an error",
  TIMEOUT: "GitHub did not answer in time",
};
const redact = (value: string) => value.replace(/(bearer\s+|\b(?:token|password|secret|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]").replace(/\b(?:gh[a-z]_|github_pat_|tfr?_)[A-Za-z0-9_-]+/g, "[REDACTED]");

export class TaskGateApplicationService implements TaskGateService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now = () => new Date().toISOString(), private readonly automationEngine = new AutomationEngine()) {}

  async get(context: RequestContext, taskId: string): Promise<{ gate: TaskGateEntity | null; readiness: MergeReadiness | null }> {
    return this.unitOfWork.run(async (r) => {
      const { task, project } = await this.load(r, context, taskId);
      const gate = await r.gates.findByTask(taskId);
      return { gate, readiness: gate && await mergeReadiness(r, project, task, gate) };
    });
  }

  async record(context: RequestContext, taskId: string, input: GateEvidence) {
    return this.unitOfWork.run(async (r) => {
      // The Merge Worker records evidence all the time; without a lock it could overwrite a decision made meanwhile.
      await r.plans.lockTask(taskId);
      const { task, project } = await this.load(r, context, taskId);
      if (!(context.actor.role === "ADMIN" || context.actor.userId === project.ownerId || (context.actor.kind === "AGENT" && context.actor.tokenScopes?.includes("task:gate:evidence")))) throw new ForbiddenError("Only the project owner, administrator, or authorized CI agent can record gate evidence");
      this.validateEvidence(input);
      const pullRequestUrl = canonicalPullRequest(input.pullRequestUrl ?? null);
      if (pullRequestUrl && pullRequestUrl !== canonicalPullRequest(task.pullRequestUrl)) throw new ConflictError("The task no longer shows this pull request");
      const baseRef = input.baseRef ?? null;

      const existing = await r.gates.findByTask(taskId);
      const newHead = Boolean(existing && existing.headSha !== input.headSha);
      const differs = (before: string | null | undefined, after: string | null) => Boolean(before && after && before !== after);
      // People approve one commit for one pull request and target branch. Anything else needs a fresh decision.
      const changed = newHead || differs(existing?.pullRequestUrl, pullRequestUrl) || differs(existing?.baseRef, baseRef);
      const kept = changed ? null : existing;
      const implementation = await findImplementation(r, taskId, input.headSha);
      const gate: TaskGateEntity = {
        ...CLEARED_GATE,
        ...kept,
        taskId, headSha: input.headSha,
        pullRequestUrl: pullRequestUrl ?? kept?.pullRequestUrl ?? null,
        baseRef: baseRef ?? kept?.baseRef ?? null,
        requiredChecks: [...new Set(input.requiredChecks)],
        requiredArtifactTypes: [...new Set(input.requiredArtifactTypes ?? kept?.requiredArtifactTypes ?? [])],
        checks: input.checks,
        implementationRunId: implementation.runId ?? kept?.implementationRunId ?? null,
        implementationAgentId: implementation.agentId ?? kept?.implementationAgentId ?? null,
        updatedAt: this.now(),
      };
      if (changed && !newHead) await r.gates.invalidateApprovals(taskId);
      // Repeated polls usually report the same thing; leave no trace of those.
      const evidence = ({ headSha, pullRequestUrl: url, baseRef: base, requiredChecks, requiredArtifactTypes, checks, implementationRunId, implementationAgentId }: TaskGateEntity) => JSON.stringify([headSha, url, base, requiredChecks, requiredArtifactTypes, checks.map((check) => [check.name, check.status, check.headSha, check.detailsUrl ?? null]), implementationRunId, implementationAgentId]);
      let saved = existing && !changed && evidence(existing) === evidence(gate) ? existing : await r.gates.save(gate);
      if (!saved.approvedHeadSha && saved.approvals.length && eligibleApprovals(project, saved).length >= project.reviewPolicy.requiredReviewerCount) {
        await r.gates.settleApproval(taskId, input.headSha, approvalPolicy(project, saved.implementationAgentId), this.now());
        saved = (await r.gates.findByTask(taskId))!;
      }
      if (changed && existing?.mergeStatus && existing.mergeStatus !== "MERGED") await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.merge_authorization_cleared", metadata: { authorizedHeadSha: existing.mergedHeadSha, headSha: input.headSha, baseRef } });
      // Approved work that changed needs another review. Work in any other status is already being looked at.
      if (changed && task.status === approvedStatus(project)) {
        const reviewStatus = (["IN_REVIEW", "READY_FOR_REVIEW"] as const).find((status) => project.availableStatuses.includes(status));
        if (reviewStatus && reviewStatus !== task.status) {
          const moved = await r.tasks.update(taskId, { status: reviewStatus });
          await enqueueTaskStatusWebhook(r, moved, task.status, context, null, undefined, this.now);
        }
      }
      return saved;
    });
  }

  async approve(context: RequestContext, taskId: string, headSha: string) {
    return withVisualProofRequest(this.unitOfWork, context, () => this.unitOfWork.run(async (r) => {
      const { task, project } = await this.load(r, context, taskId);
      if (context.actor.kind !== "AGENT" || !context.actor.tokenScopes?.includes("task:gate:approve")) throw new ForbiddenError("Only an agent with the task:gate:approve capability can approve a task gate");
      const findings = await blockingFindings(r, taskId, headSha);
      if (findings.length) throw new ValidationError(`Blocking review findings must be resolved before approval: ${findings.map((finding) => finding.id).join(", ")}`);
      const gate = await this.requireHead(r, taskId, headSha);
      const passed = new Set(gate.checks.filter((check) => check.headSha === headSha && check.status === "PASS").map((check) => check.name));
      const missing = gate.requiredChecks.filter((name) => !passed.has(name));
      if (missing.length) throw new ValidationError(`Required CI checks are not passing for this PR head: ${missing.join(", ")}`);
      const artifacts = await missingArtifacts(r, gate);
      if (artifacts.length) throw new ValidationError(`Required run artifacts are missing for this PR head: ${artifacts.join(", ")}`);
      const refusal = await reviewerRefusal(r, project, taskId, context.actor.userId, gate.implementationAgentId);
      if (refusal) throw new ForbiddenError(refusal);
      await assertVisualProof(r, taskId, headSha);
      const approved = await r.gates.approve(taskId, headSha, context.actor.userId, approvalPolicy(project, gate.implementationAgentId), this.now());
      if (!approved) throw new ValidationError("The PR head changed before approval");
      await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.gate_approved", metadata: { headSha, requiredChecks: gate.requiredChecks, implementationRunId: gate.implementationRunId, reviewerCount: eligibleApprovals(project, approved).length, requiredReviewerCount: project.reviewPolicy.requiredReviewerCount } });
      return approved;
    }), this.now);
  }

  /** A person authorizes one commit. The Merge Worker merges it once its required checks pass. */
  async merge(context: RequestContext, taskId: string, headSha: string) {
    return this.unitOfWork.run(async (r) => {
      await r.plans.lockTask(taskId);
      const { task, project } = await this.load(r, context, taskId);
      if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && context.actor.userId !== project.ownerId)) throw new ForbiddenError("Only a project owner or administrator can authorize a merge");
      const gate = await this.requireHead(r, taskId, headSha);
      if (gate.mergeStatus === "MERGED") throw new ConflictError("This commit is already merged");
      if (gate.mergeStatus === "AUTHORIZED" || gate.mergeStatus === "MERGING") return gate;
      const { blockers, failingChecks } = await mergeReadiness(r, project, task, gate);
      if (failingChecks.length) blockers.push(`Required CI checks are failing for this commit: ${failingChecks.join(", ")}`);
      if (blockers.length) throw new ValidationError(blockers.join(". "));
      // The policy may have changed since the last approval, so bring the recorded result up to date first.
      await r.gates.settleApproval(taskId, headSha, approvalPolicy(project, gate.implementationAgentId), this.now());
      const authorized = await r.gates.merge(taskId, headSha, context.actor.userId, this.now());
      if (!authorized) throw new ValidationError("The PR head changed before merge authorization");
      // Authorization is not a merge: pullRequestState changes only when GitHub's answer is reported.
      await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.merge_authorized", metadata: { headSha, baseRef: gate.baseRef, approvedById: authorized.approvedById, retry: gate.mergeStatus === "FAILED" } });
      return authorized;
    });
  }

  /** Pull requests in this worker's projects that may need new evidence, a merge, or a merge confirmed. */
  async mergeQueue(context: RequestContext): Promise<MergeQueueItem[]> {
    this.assertMergeWorker(context);
    return this.unitOfWork.run(async (r) => {
      const projects = new Map<string, ProjectEntity>();
      for (const project of await r.projects.listAccessible(context.actor.userId, false, "active")) projects.set(project.id, project);
      return (await r.gates.listOpenPullRequests([...projects.keys()]))
        .filter((item) => item.mergeStatus === "MERGING" || isMergeableStatus(projects.get(item.projectId)!, item.status))
        .map((item) => ({ taskId: item.taskId, taskKey: `${projects.get(item.projectId)!.key}-${item.number}`, pullRequestUrl: item.pullRequestUrl }));
    });
  }

  /** The last check before GitHub is asked to merge. Only one worker gets a yes. */
  async startMerge(context: RequestContext, taskId: string, headSha: string) {
    this.assertMergeWorker(context);
    return this.unitOfWork.run(async (r) => {
      await r.plans.lockTask(taskId);
      const { task, project } = await this.load(r, context, taskId);
      const gate = await this.requireHead(r, taskId, headSha);
      if (gate.mergedHeadSha !== headSha || !gate.mergeStatus) throw new ConflictError("Nobody authorized a merge of this commit");
      if (!gate.pullRequestUrl) throw new ConflictError("The evidence for this commit does not name its pull request");
      const { blockers, failingChecks, pendingChecks } = await mergeReadiness(r, project, task, gate);
      const waiting = [...failingChecks, ...pendingChecks];
      if (waiting.length) blockers.push(`Required CI checks have not passed: ${waiting.join(", ")}`);
      if (blockers.length) throw new ConflictError(blockers.join(". "));
      const now = this.now();
      if (!(await r.gates.startMerge(taskId, headSha, now, new Date(Date.parse(now) - MERGE_ATTEMPT_TIMEOUT_MS).toISOString()))) throw new ConflictError("This merge is already under way or finished");
      return (await r.gates.findByTask(taskId))!;
    });
  }

  /** Record what GitHub said. This is the only place the gate marks a pull request as merged. */
  async finishMerge(context: RequestContext, taskId: string, input: MergeResult) {
    this.assertMergeWorker(context);
    return this.unitOfWork.run(async (r) => {
      await r.plans.lockTask(taskId);
      const { task } = await this.load(r, context, taskId);
      const { headSha } = input;
      if (input.outcome === "FAILED") {
        const detail = input.detail?.trim();
        const error = `${FAILURES[input.reason]}${detail ? `: ${redact(detail).slice(0, 300)}` : ""}`;
        if (!(await r.gates.finishMerge(taskId, headSha, { status: "FAILED", error, commitSha: null }, this.now()))) throw new ConflictError("No merge of this commit is under way");
        await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.merge_failed", metadata: { headSha, reason: input.reason, error } });
        return r.gates.findByTask(taskId);
      }
      if (canonicalPullRequest(input.pullRequestUrl) !== canonicalPullRequest(task.pullRequestUrl)) throw new ConflictError("The task no longer shows this pull request");
      const finished = await r.gates.finishMerge(taskId, headSha, { status: "MERGED", error: null, commitSha: input.mergeCommitSha ?? null }, this.now());
      if (finished || task.pullRequestState !== "MERGED") await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.merge_confirmed", metadata: { headSha, mergeCommitSha: input.mergeCommitSha ?? null } });
      if (task.pullRequestState !== "MERGED") await this.showMerged(r, context, task);
      return r.gates.findByTask(taskId);
    }, (error) => this.persistAutomationFailure(error));
  }

  private async showMerged(r: RepositorySet, context: RequestContext, task: TaskEntity) {
    const merged = await r.tasks.update(task.id, { pullRequestState: "MERGED" });
    const automated = await this.automationEngine.apply(r, context, task, merged, "TASK_UPDATED");
    if (automated.status !== task.status) await enqueueTaskStatusWebhook(r, automated, task.status, context, null, undefined, this.now);
  }

  private async persistAutomationFailure(error: unknown) {
    if (!(error instanceof AutomationFailureError)) return;
    await this.unitOfWork.run(async (r) => { await r.activity.record(error.auditEvent); }).catch(() => undefined);
  }

  private assertMergeWorker({ actor }: RequestContext) {
    if (actor.kind !== "AGENT" || !actor.tokenScopes?.includes("task:merge")) throw new ForbiddenError("Only an agent token with the task:merge permission can perform merges");
  }

  private async requireHead(r: RepositorySet, taskId: string, headSha: string) {
    if (!sha(headSha)) throw new ValidationError("headSha must be a commit SHA");
    const gate = await r.gates.findByTask(taskId);
    if (!gate || gate.headSha !== headSha) throw new ValidationError("Gate evidence is missing for the current PR head");
    return gate;
  }

  private validateEvidence(input: GateEvidence) { if (!sha(input.headSha)) throw new ValidationError("headSha must be a commit SHA"); if (!input.requiredChecks.length) throw new ValidationError("At least one required CI check must be configured"); if (new Set(input.requiredChecks).size !== input.requiredChecks.length) throw new ValidationError("Required CI checks must be unique"); if (input.requiredArtifactTypes && new Set(input.requiredArtifactTypes).size !== input.requiredArtifactTypes.length) throw new ValidationError("Required artifact types must be unique"); if (new Set(input.checks.map((check) => check.name)).size !== input.checks.length) throw new ValidationError("CI check evidence names must be unique"); if (input.checks.some((check) => !sha(check.headSha) || !check.name || !["PASS", "FAIL", "PENDING"].includes(check.status))) throw new ValidationError("Invalid CI check evidence"); const names = new Set(input.checks.map((check) => check.name)); if (input.requiredChecks.some((name) => !names.has(name))) throw new ValidationError("Evidence must include every required CI check"); }

  private async load(r: RepositorySet, context: RequestContext, taskId: string) {
    const task = await r.tasks.findById(taskId);
    if (!task) throw new NotFoundError("Task");
    const project = await r.projects.findById(task.projectId);
    if (!project) throw new NotFoundError("Project");
    if (context.actor.role !== "ADMIN" && !(await r.memberships.isMember(project.id, context.actor.userId))) throw new ForbiddenError("You are not a member of this project");
    return { task, project };
  }
}
