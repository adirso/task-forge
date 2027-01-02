import { assertRisk, requiresDiff, reviewRisk } from "./review-risk.js";
import { randomUUID } from "node:crypto";
import { mergeBase } from "./merge-target.js";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import type { RequestContext } from "./context.js";
import type { TaskGateEntity } from "./models.js";
import { DEFAULT_AGENT_WORKFLOW, type AgentArtifactType } from "@taskforge/contracts";
import type { RepositorySet, UnitOfWork } from "./repositories.js";
import type { TaskGateService } from "./services.js";
import { assertVisualProof, withVisualProofRequest } from "./visual-proof.js";
import { repairPullRequest, reviewFindingId, trackRepair } from "./repair.js";
import { enqueueTaskStatusWebhook } from "./transition-effects.js";

const sha = (value: string) => /^[0-9a-f]{7,64}$/i.test(value);

export class TaskGateApplicationService implements TaskGateService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now = () => new Date().toISOString()) {}

  async snapshot(context: RequestContext, taskId: string) {
    return this.unitOfWork.run(async r => {
      const task = await r.tasks.findById(taskId);
      if (!task) throw new NotFoundError("Task");
      const { reviewPolicy } = await this.authorize(r, context, task.projectId);
      const gate = await r.gates.findByTask(taskId);
      if (!requiresDiff(reviewPolicy)) return { gate };
      return { requiresDiff: true, gate: gate && { ...gate, risk: reviewRisk(reviewPolicy, gate, task.pullRequestUrl) } };
    });
  }

  async get(context: RequestContext, taskId: string) { return this.unitOfWork.run(async (r) => { const task = await r.tasks.findById(taskId); if (!task) throw new NotFoundError("Task"); await this.authorize(r, context, task.projectId); return r.gates.findByTask(taskId); }); }

  async record(context: RequestContext, taskId: string, input: Pick<TaskGateEntity, "headSha" | "requiredChecks" | "checks"> & { requiredArtifactTypes?: AgentArtifactType[]; pullRequestUrl?: string; baseRef?: string; feedback?: import("@taskforge/contracts").ReviewFeedback[]; mergeConflict?: boolean; diff?: import("@taskforge/contracts").TrustedDiff }) {
    return this.unitOfWork.run(async (r) => {
      const task = await this.lockedTask(r, taskId); const project = await this.authorize(r, context, task.projectId);
      if (!(context.actor.role === "ADMIN" || context.actor.userId === project.ownerId || (context.actor.kind === "AGENT" && context.actor.tokenScopes?.includes("task:gate:evidence")))) throw new ForbiddenError("Only the project owner, administrator, or authorized CI agent can record gate evidence");
      this.validateEvidence(input);
      if (input.diff) {
        this.assertWorker(context);
        if (!input.pullRequestUrl) throw new ValidationError("Verified diff requires a PR");
      }
      if (input.pullRequestUrl && input.pullRequestUrl !== task.pullRequestUrl) throw new ValidationError("Gate PR does not match the task");
      if (Boolean(input.pullRequestUrl) !== Boolean(input.baseRef)) throw new ValidationError("PR URL and base ref must be supplied together");
      const existing = await r.gates.findByTask(taskId);
      const targetBase = await mergeBase(r, project, task);
      if (input.baseRef && input.baseRef !== targetBase) {
        const body = targetBase ? `Merge blocked. Retarget the pull request to ${targetBase}.` : "Merge blocked. No active phase branch is available for this task.";
        const recent = await r.updates.listForTask(taskId, { limit: 10 });
        if (!recent.items.some((update) => update.body === body && update.authorId === context.actor.userId)) {
          const now = this.now();
          await r.updates.create({ id: randomUUID(), taskId, authorId: context.actor.userId, body, createdAt: now, updatedAt: now });
        }
      }
      const bindingChanged = input.pullRequestUrl && (existing?.delivery?.pullRequestUrl !== input.pullRequestUrl || existing?.delivery?.baseRef !== input.baseRef);
      const changedHead = existing && (existing.headSha !== input.headSha || bindingChanged ||
        (requiresDiff(project.reviewPolicy) && JSON.stringify(existing.delivery?.diff) !== JSON.stringify(input.diff)));
      const handoff = await r.handoffs.findPublishedByTaskHead(taskId, input.headSha);
      const implementationRun = handoff ? await r.runs.findById(handoff.runId) : null;
      const implementationActor = implementationRun?.executedById ? await r.users.findById(implementationRun.executedById) : null;
      const implementationAgentId = implementationActor?.kind === "AGENT" ? implementationActor.id : null;
      if (project.reviewPolicy.requireIndependentReview && (!handoff || !implementationAgentId)) throw new ValidationError("Independent review requires a published implementation handoff for this PR head");
      const requiredArtifactTypes = input.requiredArtifactTypes ?? (changedHead ? [] : existing?.requiredArtifactTypes ?? []);
      const gate: TaskGateEntity = { repair: input.pullRequestUrl ? trackRepair(existing, input, input.mergeConflict) : existing?.repair ?? null, delivery: input.pullRequestUrl ? {
        firstSeenAt: changedHead ? this.now() : existing?.delivery?.firstSeenAt ?? existing?.updatedAt ?? this.now(),
        pendingReviewers: changedHead ? undefined : existing?.delivery?.pendingReviewers,
        diff: input.diff, humanApprovedBy: changedHead ? undefined : existing?.delivery?.humanApprovedBy, pullRequestUrl: input.pullRequestUrl, baseRef: input.baseRef!, status: changedHead ? "WAITING" : existing?.delivery?.status ?? "WAITING", error: changedHead ? null : existing?.delivery?.error ?? null, confirmedAt: changedHead ? null : existing?.delivery?.confirmedAt ?? null } : changedHead ? null : existing?.delivery ?? null, taskId, headSha: input.headSha, requiredChecks: [...new Set(input.requiredChecks)], requiredArtifactTypes: [...new Set(requiredArtifactTypes)], checks: input.checks, implementationRunId: handoff?.runId ?? (changedHead ? null : existing?.implementationRunId ?? null), implementationAgentId: implementationAgentId ?? (changedHead ? null : existing?.implementationAgentId ?? null), approvals: changedHead ? [] : existing?.approvals ?? [], approvedHeadSha: changedHead ? null : existing?.approvedHeadSha ?? null, approvedById: changedHead ? null : existing?.approvedById ?? null, approvedAt: changedHead ? null : existing?.approvedAt ?? null, mergedHeadSha: changedHead ? null : existing?.mergedHeadSha ?? null, mergedById: changedHead ? null : existing?.mergedById ?? null, mergedAt: changedHead ? null : existing?.mergedAt ?? null, updatedAt: this.now() };
      if (changedHead) await r.gates.invalidateApprovals(taskId);
      const saved = await r.gates.save(gate);
      if (changedHead) {
        // Review of the new commit is already queued or under way, or the agent that pushed it still has to hand it over.
        const { reviewHandoff, reviewStart, reReview } = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
        const settled = [reviewHandoff, reviewStart, reReview].includes(task.status) || (await r.runs.listForTask(taskId)).some((run) => ["IMPLEMENTATION", "FIX"].includes(run.kind) && ["PENDING", "RUNNING"].includes(run.status));
        const reviewStatus = project.availableStatuses.includes("IN_REVIEW") ? "IN_REVIEW" : project.availableStatuses.includes("READY_FOR_REVIEW") ? "READY_FOR_REVIEW" : null;
        // New commits on a cancelled task must not put it back into review.
        if (reviewStatus && !settled && task.status !== reviewStatus && task.status !== "CANCELLED") {
          const changed = await r.tasks.update(taskId, { status: reviewStatus });
          await enqueueTaskStatusWebhook(r, changed, task.status, context, null, undefined, this.now);
          return { ...saved, targetBase };
        }
      }
      const result = input.pullRequestUrl && input.baseRef === targetBase ? await repairPullRequest(r, context, project, task, saved, this.now(), input.feedback) : saved;
      // A busy task may have skipped intake. Missing findings must still block delivery.
      if (input.feedback?.length) {
        const handled = new Set((await r.findings.listForTask(taskId))
          .filter(f => f.disposition === "ACCEPTED" || f.disposition === "REJECTED")
          .map(f => f.id));
        const feedbackHandled = input.feedback.every(item => handled.has(reviewFindingId(task, item)));
        return { ...result, targetBase, feedbackHandled };
      }
      return { ...result, targetBase };
    });
  }

  private async assertNoBlockingFindings(r: RepositorySet, taskId: string) {
    const blockingFindings = r.findings ? (await r.findings.listForTask(taskId)).filter((finding) => ["P0", "P1", "P2"].includes(finding.severity) && ["OPEN", "FIX_NEEDED", "DEFERRED", "ESCALATED"].includes(finding.disposition)) : [];
    if (blockingFindings.length) throw new ValidationError(`Blocking review findings must be resolved before approval: ${blockingFindings.map((finding) => finding.id).join(", ")}`);
  }

  async approve(context: RequestContext, taskId: string, headSha: string, deferUntilHuman = false) {
    return withVisualProofRequest(this.unitOfWork, context, () => this.unitOfWork.run(async (r) => {
      const task = await this.lockedTask(r, taskId); const project = await this.authorize(r, context, task.projectId);
      if (context.actor.kind === "HUMAN" && (context.actor.role === "ADMIN" || context.actor.userId === project.ownerId) && requiresDiff(project.reviewPolicy)) {
        this.assertNotCancelled(task);
        const gate = await this.requireReady(r, taskId, headSha);
        const risk = reviewRisk(project.reviewPolicy, gate, task.pullRequestUrl);
        if (!gate.delivery || risk.blocked || !risk.humanPending) throw new ValidationError(risk.blocked ?? "No protected paths pending approval");
        await assertVisualProof(r, taskId, headSha);
        await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.gate_approved", metadata: { headSha, protectedPathApproval: true } });
        const pending = gate.delivery.pendingReviewers ?? [];
        let saved = await r.gates.save({ ...gate, delivery: { ...gate.delivery, pendingReviewers: undefined, humanApprovedBy: context.actor.userId }, updatedAt: this.now() });
        // A runner may have finished before the owner arrived. Apply its signed verdict only now.
        const policy = project.reviewPolicy;
        if (pending.length && task.status === (project.agentWorkflow?.approved ?? "APPROVED")) {
          await this.assertNoBlockingFindings(r, taskId);
          for (const id of pending) {
            if (policy.allowedReviewerAgentIds.length && !policy.allowedReviewerAgentIds.includes(id)) continue;
            if (policy.requireIndependentReview && (!gate.implementationAgentId || gate.implementationAgentId === id || await this.implementedSharedTask(r, taskId, id))) continue;
            saved = await r.gates.approve(taskId, headSha, id, { requiredReviewerCount: risk.required, named: risk.named, excludedReviewerId: policy.requireIndependentReview ? gate.implementationAgentId : null, allowedReviewerIds: policy.allowedReviewerAgentIds }, this.now()) ?? saved;
          }
        }
        return saved;
      }
      if (context.actor.kind !== "AGENT" || !context.actor.tokenScopes?.includes("task:gate:approve")) throw new ForbiddenError("Only an agent with the task:gate:approve capability can approve a task gate");
      const policy = project.reviewPolicy;
      await this.assertNoBlockingFindings(r, taskId);
      const gate = await this.requireReady(r, taskId, headSha);
      if (policy.requireIndependentReview && (!gate.implementationAgentId || gate.implementationAgentId === context.actor.userId)) throw new ForbiddenError("The implementing agent cannot approve its own work");
      if (policy.requireIndependentReview && await this.implementedSharedTask(r, taskId, context.actor.userId)) throw new ForbiddenError("The implementing agent cannot approve its own work");
      if (policy.allowedReviewerAgentIds.length && !policy.allowedReviewerAgentIds.includes(context.actor.userId)) throw new ForbiddenError("This agent is not allowed by the project review policy");
      await assertVisualProof(r, taskId, headSha);
      const risk = reviewRisk(policy, gate, task.pullRequestUrl);
      if (deferUntilHuman && risk.humanPending && !risk.blocked && gate.delivery && task.status === (project.agentWorkflow?.approved ?? "APPROVED")) {
        const pendingReviewers = [...new Set([...(gate.delivery.pendingReviewers ?? []), context.actor.userId])];
        return r.gates.save({ ...gate, delivery: { ...gate.delivery, pendingReviewers }, updatedAt: this.now() });
      }
      if (risk.blocked || risk.humanPending) throw new ValidationError(risk.blocked ?? "Protected paths require human approval");
      const approved = await r.gates.approve(taskId, headSha, context.actor.userId, { requiredReviewerCount: risk.required, named: risk.named, excludedReviewerId: policy.requireIndependentReview ? gate.implementationAgentId : null, allowedReviewerIds: policy.allowedReviewerAgentIds }, this.now()); if (!approved) throw new ValidationError("The PR head changed before approval");
      const eligibleReviewerCount = this.eligibleApprovals(approved, project.reviewPolicy).length;
      await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.gate_approved", metadata: { headSha, requiredChecks: gate.requiredChecks, implementationRunId: gate.implementationRunId, reviewerCount: eligibleReviewerCount, requiredReviewerCount: risk.required } }); return approved;
    }), this.now);
  }

  async merge(context: RequestContext, taskId: string, headSha: string) {
    return this.unitOfWork.run(async (r) => {
      const task = await this.lockedTask(r, taskId); const project = await this.authorize(r, context, task.projectId);
      if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && context.actor.userId !== project.ownerId)) throw new ForbiddenError("Only a project owner or administrator can authorize a merge");
      this.assertNotCancelled(task);
      await this.requireReady(r, taskId, headSha, false); await assertVisualProof(r, taskId, headSha); const gate = await r.gates.findByTask(taskId); if (!gate?.approvedHeadSha || gate.approvedHeadSha !== headSha) throw new ValidationError("A Codex approval for the current PR head is required before merging");
      assertRisk(project.reviewPolicy, gate, task.pullRequestUrl);
      const eligibleApprovals = this.eligibleApprovals(gate, project.reviewPolicy);
      if (project.reviewPolicy.requireIndependentReview && !gate.implementationAgentId) throw new ValidationError("Independent review requires recorded implementation provenance for the current PR head");
      if (eligibleApprovals.length < project.reviewPolicy.requiredReviewerCount) throw new ValidationError(`The current review policy requires ${project.reviewPolicy.requiredReviewerCount} eligible agent approval(s)`);
      if (gate.delivery && gate.delivery.pullRequestUrl !== task.pullRequestUrl) throw new ValidationError("The task PR changed; fresh evidence and approval are required");
      if (gate.delivery) await r.gates.save({ ...gate, delivery: { ...gate.delivery, status: "WAITING", error: null }, updatedAt: this.now() });
      const merged = await r.gates.merge(taskId, headSha, context.actor.userId, this.now()); if (!merged) throw new ValidationError("The PR head changed before merge authorization");
      // Authorization is not a merge: pullRequestState changes only when a confirmed source such as Delivery Monitor reports it.
      await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.merge_authorized", metadata: { headSha, approvedById: gate.approvedById } }); return merged;
    });
  }

  /** Dedicated worker capability cannot approve or authorize a merge. */
  async execute(context: RequestContext, taskId: string, input: { headSha: string; pullRequestUrl: string; baseRef: string }) {
    return this.unitOfWork.run(async (r) => {
      const task = await this.lockedTask(r, taskId);
      const project = await this.authorize(r, context, task.projectId);
      this.assertWorker(context);
      this.assertNotCancelled(task);
      const gate = await this.requireReady(r, taskId, input.headSha);
      this.assertBinding(gate, task.pullRequestUrl, input);
      if (input.baseRef !== await mergeBase(r, project, task)) throw new ValidationError("PR base does not match the project merge target");
      if (gate.delivery?.status === "FAILED") throw new ValidationError("A human must retry the failed merge before execution");
      if (gate.mergedHeadSha !== input.headSha || !gate.mergedById || gate.approvedHeadSha !== input.headSha) throw new ValidationError("Human authorization and agent approval are required for this head");
      assertRisk(project.reviewPolicy, gate, task.pullRequestUrl);
      const authorizer = await r.users.findById(gate.mergedById);
      if (!authorizer || authorizer.kind !== "HUMAN" || (authorizer.role !== "ADMIN" && authorizer.id !== project.ownerId)) throw new ForbiddenError("Merge authorizer is no longer an owner or administrator");
      if (project.reviewPolicy.requireIndependentReview && !gate.implementationAgentId) throw new ValidationError("Implementation provenance is required");
      if (this.eligibleApprovals(gate, project.reviewPolicy).length < project.reviewPolicy.requiredReviewerCount) throw new ValidationError("Current review policy requires additional eligible approvals");
      const findings = await r.findings.listForTask(taskId);
      if (findings.some((f) => ["P0", "P1", "P2"].includes(f.severity) && ["OPEN", "FIX_NEEDED", "DEFERRED", "ESCALATED"].includes(f.disposition))) throw new ValidationError("Blocking review findings must be resolved before merging");
      await assertVisualProof(r, taskId, input.headSha);
      return gate;
    });
  }

  async result(context: RequestContext, taskId: string, input: { headSha: string; pullRequestUrl: string; baseRef: string; status: "FAILED" | "MERGED"; error?: string }) {
    return this.unitOfWork.run(async (r) => {
      const task = await this.lockedTask(r, taskId);
      await this.authorize(r, context, task.projectId); this.assertWorker(context);
      const gate = await r.gates.findByTask(taskId);
      if (!gate || gate.headSha !== input.headSha) throw new ValidationError("PR head changed before the merge result");
      this.assertBinding(gate, task.pullRequestUrl, input);
      // Cancelling revokes the authorization, but GitHub may already have accepted the merge. Record what GitHub confirmed.
      const mergedDuringCancellation = input.status === "MERGED" && task.status === "CANCELLED" && gate.approvedHeadSha === input.headSha;
      if (gate.mergedHeadSha !== input.headSha && !mergedDuringCancellation) throw new ValidationError("Merge was not authorized for this head");
      // Concurrent workers and delayed callbacks must never demote a confirmed merge.
      if (gate.delivery?.status === "MERGED") return gate;
      const saved = await r.gates.save({ ...gate, delivery: { ...gate.delivery!, status: input.status, error: input.status === "FAILED" ? input.error ?? "GitHub merge failed" : null, confirmedAt: input.status === "MERGED" ? this.now() : null }, updatedAt: this.now() });
      if (input.status === "MERGED") await r.tasks.update(taskId, { pullRequestState: "MERGED" });
      await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: input.status === "MERGED" ? "task.merge_confirmed" : "task.merge_failed", metadata: { headSha: input.headSha, error: saved.delivery?.error } });
      return saved;
    });
  }

  /** Locks the task first, so a concurrent cancellation is either visible here or applied after this change. */
  private async lockedTask(r: Parameters<Parameters<UnitOfWork["run"]>[0]>[0], taskId: string) {
    await r.plans.lockTask(taskId);
    const task = await r.tasks.findById(taskId); if (!task) throw new NotFoundError("Task");
    return task;
  }
  private assertNotCancelled(task: { status: string }) {
    if (task.status === "CANCELLED") throw new ValidationError("The task is cancelled. Reopen it and authorize the merge again");
  }
  private assertWorker(context: RequestContext) {
    if (context.actor.kind !== "AGENT" || !context.actor.tokenScopes?.includes("task:gate:execute")) throw new ForbiddenError("Only the dedicated merge worker can execute merges");
  }
  private assertBinding(gate: TaskGateEntity, taskUrl: string | null, input: { pullRequestUrl: string; baseRef: string }) {
    if (!gate.delivery || gate.delivery.pullRequestUrl !== input.pullRequestUrl || taskUrl !== input.pullRequestUrl || gate.delivery.baseRef !== input.baseRef) throw new ValidationError("PR or target branch changed; fresh approval is required");
  }

  /** Escalation or a provider limit hands the branch to a second implementer, but the first one's commits are still in the head. */
  private async implementedSharedTask(r: Parameters<Parameters<UnitOfWork["run"]>[0]>[0], taskId: string, agentId: string) {
    const runs = await r.runs.listForTask(taskId);
    if (!runs.some((run) => run.escalationStatus || run.movedFromAgentId)) return false;
    for (const run of runs) {
      // An agent that was moved off a run may already have pushed part of it.
      if (run.movedFromAgentId === agentId && ["IMPLEMENTATION", "FIX"].includes(run.kind)) return true;
      if (run.executedById === agentId && ["IMPLEMENTATION", "FIX"].includes(run.kind) && (await r.handoffs.findByRun(run.id))?.status === "PUBLISHED") return true;
    }
    return false;
  }

  private async requireReady(r: Parameters<Parameters<UnitOfWork["run"]>[0]>[0], taskId: string, headSha: string, requireChecks = true) {
    if (!sha(headSha)) throw new ValidationError("headSha must be a commit SHA"); const gate = await r.gates.findByTask(taskId); if (!gate || gate.headSha !== headSha) throw new ValidationError("Gate evidence is missing for the current PR head");
    const required = new Set(gate.requiredChecks); const passed = new Set(gate.checks.filter((check) => check.headSha === headSha && check.status === "PASS").map((check) => check.name)); const missing = [...required].filter((check) => !passed.has(check)); if (requireChecks && missing.length) throw new ValidationError(`Required CI checks are not passing for this PR head: ${missing.join(", ")}`);
    const requiredArtifacts = gate.requiredArtifactTypes ?? [];
    if (requiredArtifacts.length) { const artifacts = await r.artifacts.listForTask(taskId, headSha); const present = new Set(artifacts.map((artifact) => artifact.type)); const missingArtifacts = requiredArtifacts.filter((type) => !present.has(type)); if (missingArtifacts.length) throw new ValidationError(`Required run artifacts are missing for this PR head: ${missingArtifacts.join(", ")}`); }
    return gate;
  }
  private validateEvidence(input: Pick<TaskGateEntity, "headSha" | "requiredChecks" | "checks"> & { requiredArtifactTypes?: AgentArtifactType[] }) { if (!sha(input.headSha)) throw new ValidationError("headSha must be a commit SHA"); if (!input.requiredChecks.length) throw new ValidationError("At least one required CI check must be configured"); if (new Set(input.requiredChecks).size !== input.requiredChecks.length) throw new ValidationError("Required CI checks must be unique"); if (input.requiredArtifactTypes && new Set(input.requiredArtifactTypes).size !== input.requiredArtifactTypes.length) throw new ValidationError("Required artifact types must be unique"); if (new Set(input.checks.map((check) => check.name)).size !== input.checks.length) throw new ValidationError("CI check evidence names must be unique"); if (input.checks.some((check) => !sha(check.headSha) || !check.name || !["PASS", "FAIL", "PENDING"].includes(check.status))) throw new ValidationError("Invalid CI check evidence"); const names = new Set(input.checks.map((check) => check.name)); if (input.requiredChecks.some((name) => !names.has(name))) throw new ValidationError("Evidence must include every required CI check"); }
  private eligibleApprovals(gate: TaskGateEntity, policy: { requireIndependentReview: boolean; allowedReviewerAgentIds: string[] }) { return gate.approvals.filter((approval) => (!policy.requireIndependentReview || approval.reviewerId !== gate.implementationAgentId) && (!policy.allowedReviewerAgentIds.length || policy.allowedReviewerAgentIds.includes(approval.reviewerId))); }
  private async authorize(r: Parameters<Parameters<UnitOfWork["run"]>[0]>[0], context: RequestContext, projectId: string) { const project = await r.projects.findById(projectId); if (!project) throw new NotFoundError("Project"); if (context.actor.role !== "ADMIN" && !(await r.memberships.isMember(projectId, context.actor.userId))) throw new ForbiddenError("You are not a member of this project"); return project; }
}
