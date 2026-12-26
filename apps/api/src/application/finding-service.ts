import { randomUUID } from "node:crypto";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import type { RequestContext } from "./context.js";
import type { FindingDisposition, ProjectEntity, TaskFindingEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";
import type { TaskFindingService } from "./services.js";
import { AutomationEngine, AutomationFailureError } from "./automation-service.js";
import { managedHandOverRole, recordHandOver } from "./managed-hand-over.js";
import { revokeMergeOnCancellation } from "./merge-authorization.js";
import { enqueueTaskStatusWebhook } from "./transition-effects.js";
import { decideFixEscalation, recordFixEscalation } from "./fix-escalation.js";
import { createFixRun } from "./run-service.js";

export class TaskFindingApplicationService implements TaskFindingService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now = () => new Date().toISOString(), private readonly newId = randomUUID, private readonly automationEngine = new AutomationEngine()) {}

  async list(context: RequestContext, taskId: string) {
    return this.unitOfWork.run(async (r) => { const task = await r.tasks.findById(taskId); if (!task) throw new NotFoundError("Task"); await this.authorize(r, context, task.projectId); return r.findings.listForTask(taskId); });
  }

  async create(context: RequestContext, taskId: string, input: { severity: TaskFindingEntity["severity"]; title: string; body: string; filePath?: string | null; lineNumber?: number | null; runId?: string | null }) {
    return this.unitOfWork.run(async (r) => {
      const task = await r.tasks.findById(taskId); if (!task) throw new NotFoundError("Task"); await this.authorize(r, context, task.projectId);
      if (!input.title.trim() || !input.body.trim()) throw new ValidationError("Finding title and body are required");
      if (input.runId) { const run = await r.runs.findById(input.runId); if (!run || run.taskId !== taskId) throw new ValidationError("runId must reference a run for this task"); }
      const now = this.now(); const finding: TaskFindingEntity = { id: this.newId(), taskId, runId: input.runId ?? null, authorId: context.actor.userId, severity: input.severity, title: input.title.trim(), body: input.body.trim(), filePath: input.filePath?.trim() || null, lineNumber: input.lineNumber ?? null, disposition: "OPEN", dispositionById: null, dispositionReason: null, decisionOwnerId: null, dueAt: null, createdAt: now, updatedAt: now };
      const created = await r.findings.create(finding); await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.finding_created", metadata: { findingId: finding.id, severity: finding.severity } }); return created;
    });
  }

  async dispose(context: RequestContext, findingId: string, input: { disposition: FindingDisposition; reason?: string | null; decisionOwnerId?: string | null; dueAt?: string | null; headSha?: string | null }) {
    return this.unitOfWork.run(async (r) => {
      const finding = await r.findings.findById(findingId); if (!finding) throw new NotFoundError("Finding"); const task = await r.tasks.findById(finding.taskId); if (!task) throw new NotFoundError("Task"); const project = await this.authorize(r, context, task.projectId);
      if (finding.disposition === "FIX_NEEDED") return this.acceptVerifiedFix(r, context, project, finding, input);
      if (context.actor.role !== "ADMIN" && context.actor.userId !== project.ownerId && context.actor.userId !== finding.authorId) throw new ForbiddenError("Only the finding author, project owner, or administrator can change a finding disposition");
      if (finding.disposition !== "OPEN" && finding.disposition !== "DEFERRED" && finding.disposition !== "ESCALATED") throw new ValidationError("Finding disposition is already terminal");
      const reason = input.reason?.trim() || null;
      if (["ACCEPTED", "FIX_NEEDED", "DEFERRED", "REJECTED", "ESCALATED"].includes(input.disposition) && !reason) throw new ValidationError("A disposition reason is required");
      if (["DEFERRED", "ESCALATED"].includes(input.disposition) && (!input.decisionOwnerId || !input.dueAt || Number.isNaN(Date.parse(input.dueAt)))) throw new ValidationError("Deferred decisions require a decision owner and due date");
      const now = this.now();
      if (input.dueAt && Date.parse(input.dueAt) <= Date.parse(now)) throw new ValidationError("Decision due date must be in the future");
      if (input.decisionOwnerId && !(await r.users.findById(input.decisionOwnerId))) throw new NotFoundError("Decision owner");
      if (input.disposition === "FIX_NEEDED" && !project.availableStatuses.includes("FIX_NEEDED") && !project.availableStatuses.includes("IN_PROGRESS")) throw new ValidationError("Project workflow must enable FIX_NEEDED or IN_PROGRESS before requesting fixes");
      if (input.disposition === "ESCALATED" && !project.availableStatuses.includes("PENDING_DECISION")) throw new ValidationError("Project workflow must enable PENDING_DECISION before escalating a finding");
      const targetStatus = input.disposition === "FIX_NEEDED" ? (project.availableStatuses.includes("FIX_NEEDED") ? "FIX_NEEDED" : "IN_PROGRESS") : input.disposition === "ESCALATED" ? "PENDING_DECISION" : null;
      if (targetStatus && task.status !== targetStatus && !({ IN_REVIEW: ["FIX_NEEDED", "IN_PROGRESS", "PENDING_DECISION"], RE_REVIEW: ["FIX_NEEDED", "IN_PROGRESS", "PENDING_DECISION"], READY_FOR_REVIEW: ["FIX_NEEDED", "IN_PROGRESS", "PENDING_DECISION"], IN_PROGRESS: ["FIX_NEEDED", "PENDING_DECISION"] } as Record<string, string[]>)[task.status]?.includes(targetStatus)) throw new ValidationError(`Task status ${task.status} cannot transition to ${targetStatus} for this decision`);
      const updated = await r.findings.dispose(findingId, input.disposition, context.actor.userId, reason, input.decisionOwnerId ?? null, input.dueAt ?? null, now); if (!updated) throw new ValidationError("Finding disposition changed before this decision was recorded");
      if (input.disposition === "FIX_NEEDED") {
        const fixStatus = project.availableStatuses.includes("FIX_NEEDED") ? "FIX_NEEDED" : project.availableStatuses.includes("IN_PROGRESS") ? "IN_PROGRESS" : null;
        if (!fixStatus) throw new ValidationError("Project workflow must enable FIX_NEEDED or IN_PROGRESS before requesting fixes");
        const gate = await r.gates.findByTask(task.id);
        if (gate) {
          await r.gates.invalidateApprovals(task.id);
          await r.gates.save({ ...gate, approvals: [], approvedHeadSha: null, approvedById: null, approvedAt: null, mergedHeadSha: null, mergedById: null, mergedAt: null, updatedAt: now });
        }
        const changed = await r.tasks.update(task.id, { status: fixStatus });
        const cycle = await r.runs.cycleState(task.id);
        const managedRole = await managedHandOverRole(r, project, changed);
        // The manager asks the owner for more runs, so reaching the limit does not block the request.
        if (!managedRole && cycle.count >= cycle.limit) throw new ValidationError("Task has reached the maximum autonomous delivery cycle limit");
        const assignee = task.assigneeId ? await r.users.findById(task.assigneeId) : null;
        // FIX_NEEDED entries count review rounds; IN_PROGRESS also covers first attempts, so count executed fixes instead.
        const fixRequests = async () => fixStatus === "FIX_NEEDED" ? r.tasks.countStatusEntries(task.id, fixStatus) : (await r.runs.listForTask(task.id)).filter((item) => item.kind === "FIX" && item.executedById).length + 1;
        // In a managed project only a move into the status escalates, and the manager applies a model-only policy itself.
        const mayEscalate = !managedRole || (task.status !== fixStatus && cycle.count < cycle.limit && Boolean(project.escalationPolicy?.agentId));
        const escalation = project.escalationPolicy && mayEscalate ? await decideFixEscalation(r, project, task, await fixRequests()) : null;
        // Otherwise the manager picks the implementer; a run created here would belong to the reviewer.
        const run = !managedRole || escalation?.outcome === "ESCALATED" ? await createFixRun(r, context, task, escalation, now, this.newId) : null;
        const automated = await this.automationEngine.apply(r, context, task, changed, "TASK_UPDATED");
        const routed = escalation?.agentId && automated.assigneeId !== escalation.agentId ? await r.tasks.update(task.id, { assigneeId: escalation.agentId }) : automated;
        // Several findings can be sent back in one round; say so once.
        if (escalation && task.status !== fixStatus) await recordFixEscalation(r, context, task, escalation, run?.id ?? null, now, this.newId);
        const reassigned = routed.assigneeId !== task.assigneeId;
        if (managedRole && !run && reassigned) await recordHandOver(r, routed, managedRole, now);
        if (!managedRole || run || reassigned) await enqueueTaskStatusWebhook(r, routed, task.status, context, run?.id ?? null, this.newId, this.now);
      } else if (input.disposition === "ESCALATED") {
        const changed = await r.tasks.update(task.id, { status: "PENDING_DECISION" });
        const automated = await this.automationEngine.apply(r, context, task, changed, "TASK_UPDATED");
        await revokeMergeOnCancellation(r, context, task, automated, now);
        await enqueueTaskStatusWebhook(r, automated, task.status, context, null, this.newId, this.now);
      }
      await r.activity.record({ projectId: task.projectId, taskId: task.id, actorId: context.actor.userId, action: "task.finding_disposed", metadata: { findingId, disposition: input.disposition, reason, decisionOwnerId: input.decisionOwnerId ?? null, dueAt: input.dueAt ?? null } }); return updated;
    }, (error) => this.persistAutomationFailure(error));
  }

  /**
   * A finding sent back for a fix blocks the merge gate until someone other than the fixing agent verifies the
   * published fix. Only the finding changes: approval and merge authorization still have to be given separately.
   */
  private async acceptVerifiedFix(r: RepositorySet, context: RequestContext, project: ProjectEntity, finding: TaskFindingEntity, input: { disposition: FindingDisposition; reason?: string | null; headSha?: string | null }) {
    if (input.disposition !== "ACCEPTED") throw new ValidationError("A finding sent back for a fix can only be accepted, after its fix is re-reviewed");
    const reason = input.reason?.trim();
    if (!reason) throw new ValidationError("A disposition reason is required");
    if (!input.headSha) throw new ValidationError("headSha of the re-reviewed commit is required to accept a fix");
    const { actor } = context;
    // Serialize with status changes and other decisions on this task.
    await r.plans.lockTask(finding.taskId);
    const runs = await r.runs.listForTask(finding.taskId);
    const published = [];
    for (const run of runs.filter((item) => item.kind === "IMPLEMENTATION" || item.kind === "FIX")) {
      const handoff = await r.handoffs.findByRun(run.id);
      if (handoff?.status === "PUBLISHED") published.push({ run, handoff });
    }
    const fixes = published.filter(({ handoff }) => Date.parse(handoff.createdAt) >= Date.parse(finding.updatedAt)).sort((a, b) => Date.parse(b.handoff.createdAt) - Date.parse(a.handoff.createdAt));
    const latest = fixes[0];
    if (!latest) throw new ValidationError("No fix has been published since this finding was sent back");
    if (latest.handoff.headSha !== input.headSha) throw new ValidationError("headSha is not the latest published fix; re-review the current commit");
    let reviewRunId: string | null = null;
    if (actor.kind === "HUMAN") {
      if (actor.role !== "ADMIN" && actor.userId !== project.ownerId && actor.userId !== finding.authorId) throw new ForbiddenError("Only the finding author, project owner, administrator, or re-reviewing agent can accept a fix");
    } else {
      const policy = project.reviewPolicy;
      if (policy.requireIndependentReview && fixes.some(({ run }) => run.executedById === actor.userId)) throw new ForbiddenError("The implementing agent cannot accept its own fix");
      if (policy.allowedReviewerAgentIds.length && !policy.allowedReviewerAgentIds.includes(actor.userId)) throw new ForbiddenError("This agent is not allowed by the project review policy");
      const review = runs.find((run) => (run.kind === "REVIEW" || run.kind === "RE_REVIEW") && run.status === "RUNNING" && run.leaseOwner === actor.userId && Date.parse(run.createdAt) >= Date.parse(latest.handoff.createdAt));
      if (!review) throw new ForbiddenError("An agent can accept a fix only during its own review run started after the fix was published");
      reviewRunId = review.id;
    }
    const updated = await r.findings.acceptFix(finding.id, actor.userId, reason, this.now());
    if (!updated) throw new ValidationError("Finding disposition changed before this decision was recorded");
    await r.activity.record({ projectId: project.id, taskId: finding.taskId, actorId: actor.userId, action: "task.finding_disposed", metadata: { findingId: finding.id, disposition: "ACCEPTED", reason, previousDisposition: finding.disposition, previousReason: finding.dispositionReason, headSha: input.headSha, fixRunId: latest.run.id, reviewRunId } });
    return updated;
  }

  private async persistAutomationFailure(error: unknown) {
    if (!(error instanceof AutomationFailureError)) return;
    await this.unitOfWork.run(async (repositories) => {
      await repositories.activity.record(error.auditEvent);
    }).catch(() => undefined);
  }

  private async authorize(r: RepositorySet, context: RequestContext, projectId: string) { const project = await r.projects.findById(projectId); if (!project) throw new NotFoundError("Project"); if (context.actor.role !== "ADMIN" && !(await r.memberships.isMember(projectId, context.actor.userId))) throw new ForbiddenError("You are not a member of this project"); return project; }
}
