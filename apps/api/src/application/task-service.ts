import { assertCriteria, changeCriteria, numberCriteria } from "./criteria.js";
import { assertRisk, requiresDiff, reviewRisk } from "./review-risk.js";
import { randomUUID } from "node:crypto";
import { DEFAULT_AGENT_WORKFLOW, DEFAULT_DEPENDENCY_RESOLUTION_STATUSES, TASK_CLAIM_SOURCE_STATUSES, TASK_CLAIM_TARGET_STATUS, TASK_REVIEW_STATUSES, type AgentRoutingRequest, type TaskStatus } from "@taskforge/contracts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import { assertTokenScope, type ProjectContext, type RequestContext } from "./context.js";
import type { PageRequest, ProjectEntity, TaskDependencyEntity, TaskEntity, TaskUpdateEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";
import type { TaskCreateInput, TaskFilters, TaskService, TaskUpdateInput } from "./services.js";
import { AutomationEngine, AutomationFailureError } from "./automation-service.js";
import { acceptsTask, supportsTask, byWorkload, normalizeRepository } from "./agent-eligibility.js";
import { chooseReviewer, providerFallback, providerHold, providerPolicyEnabled } from "./review-provider.js";
import { agentUnavailableReason, postTaskNote, decideFixEscalation, recordFixEscalation } from "./fix-escalation.js";
import { createFixRun } from "./run-service.js";
import { assertHandoffProof, assertVisualProofForTask, withVisualProofRequest } from "./visual-proof.js";
import { managedHandOverRole, recordHandOver } from "./managed-hand-over.js";
import { revokeMergeOnCancellation } from "./merge-authorization.js";
import { enqueueTaskAssignedWebhook, enqueueTaskStatusWebhook } from "./transition-effects.js";

export class TaskApplicationService implements TaskService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now: () => string = () => new Date().toISOString(), private readonly newId: () => string = randomUUID, private readonly automationEngine = new AutomationEngine()) {}

  async list(context: ProjectContext, filters: TaskFilters | undefined, page: PageRequest) { return this.unitOfWork.run(async (repositories) => { await this.assertProjectAccess(repositories, context); return repositories.tasks.listByProject(context.projectId, filters, page); }); }

  private BRANCH_FIELDS = new Set(["branch", "pullRequestUrl", "pullRequestTitle", "pullRequestState"] as const);
  private META_FIELDS = new Set(["title", "description", "definitionOfDone", "acceptanceCriteria", "expectedFiles", "priority", "type", "assigneeId", "parentId", "dueDate", "estimatePoints", "phaseId", "tags", "dependencyIds"] as const);


  async get(context: RequestContext, taskId: string) { return this.unitOfWork.run(async (repositories) => { const task = await this.requireTask(repositories, taskId); await this.assertProjectAccess(repositories, context, task.projectId); return task; }); }

  async create(context: ProjectContext, input: TaskCreateInput, sourceUrl?: string) {
    return this.unitOfWork.run(async (repositories) => {
      assertTokenScope(context, "task:create");
      const project = await this.assertProjectAccess(repositories, context);
      const phaseId = input.phaseId === undefined ? (await repositories.phases.findActive(context.projectId))?.id ?? null : input.phaseId;
      const normalized = { ...input, description: input.description ?? "", definitionOfDone: input.definitionOfDone ?? "", status: input.status ?? project.defaultStatus, priority: input.priority ?? "MEDIUM", type: input.type ?? "FEATURE", assigneeId: input.assigneeId ?? null, parentId: input.parentId ?? null, branch: input.branch ?? null, dueDate: input.dueDate ?? null, estimatePoints: input.estimatePoints ?? null, phaseId, pullRequestUrl: input.pullRequestUrl ?? null, pullRequestTitle: input.pullRequestTitle ?? null, pullRequestState: input.pullRequestState ?? null };
      this.assertStatusAvailable(project.availableStatuses, normalized.status);
      if (sourceUrl && (phaseId !== null || !["BACKLOG", "REFINING"].includes(normalized.status) || Object.values(project.agentWorkflow ?? {}).includes(normalized.status))) {
        throw new ValidationError("Select an intake status outside the agent workflow");
      }
      await this.validateRelations(repositories, context.projectId, null, normalized);
      const allocation = await repositories.tasks.allocateNumber(context.projectId, normalized.status);
      const now = this.now();
      const { acceptanceCriteria, tags: _tags, dependencyIds: _dependencyIds, ...taskFields } = normalized;
      const task: TaskEntity = { ...taskFields, criteria: numberCriteria(acceptanceCriteria ?? []), id: this.newId(), projectId: context.projectId, number: allocation.number, position: allocation.position, creatorId: context.actor.userId, createdAt: now, updatedAt: now } as TaskEntity;
      if (task.criteria?.length && [project.agentWorkflow?.approved ?? "APPROVED", project.agentWorkflow?.reviewHandoff ?? "READY_FOR_REVIEW", project.agentWorkflow?.reReview ?? "RE_REVIEW"].includes(task.status)) {
        throw new ValidationError("Create the task before submitting criteria for review");
      }
      await repositories.tasks.create(task);
      await this.replaceMetadata(repositories, task, normalized.tags, normalized.dependencyIds, now);
      await repositories.activity.record({ projectId: task.projectId, taskId: task.id, actorId: context.actor.userId, action: "task.created", metadata: { title: task.title } });
      // Unreviewed tracker content must never trigger creation rules or assignment.
      if (sourceUrl) {
        await repositories.tasks.linkImport(task.projectId, sourceUrl, task.id);
        return task;
      }
      if (task.assigneeId && task.assigneeId !== context.actor.userId) await this.notify(repositories, task.assigneeId, task, context, "TASK_ASSIGNED", "Task assigned to you");
      const automated = await this.automationEngine.apply(repositories, context, null, task, "TASK_CREATED");
      if (automated.criteria?.length && automated.status !== task.status) {
        const flow = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
        if ([flow.reviewHandoff, flow.reReview, flow.approved].includes(automated.status)) await assertCriteria(repositories, automated, automated.status === flow.approved);
      }
      if (automated.pullRequestUrl && (automated.pullRequestState !== "MERGED" || context.actor.kind !== "HUMAN") && project.reviewPolicy && requiresDiff(project.reviewPolicy) && [project.agentWorkflow?.approved, "APPROVED", "DONE"].includes(automated.status)) {
        assertRisk(project.reviewPolicy, null, automated.pullRequestUrl);
      }
      if (automated.assigneeId && automated.assigneeId !== context.actor.userId) await enqueueTaskAssignedWebhook(repositories, automated, context, this.newId, this.now);
      return repositories.tasks.findById ? await repositories.tasks.findById(automated.id) ?? automated : automated;
    }, (error) => this.persistAutomationFailure(error));
  }

  async update(context: RequestContext, taskId: string, input: TaskUpdateInput) {
    return withVisualProofRequest(this.unitOfWork, context, () => this.unitOfWork.run(async (repositories) => {
      if (input.status || input.acceptanceCriteria || input.criterionProof || input.criterionReview) await repositories.plans?.lockTask(taskId);
      const existing = await this.requireTask(repositories, taskId);
      await this.assertProjectAccess(repositories, context, existing.projectId);
      // Check field-level scopes when token has an explicit scope list
      const hasField = (keys: ReadonlySet<string>) => Object.keys(input).some((k) => keys.has(k));
      if ("status" in input) assertTokenScope(context, "task:update:status");
      if (hasField(this.BRANCH_FIELDS)) assertTokenScope(context, "task:update:branch");
      if (hasField(this.META_FIELDS)) assertTokenScope(context, "task:update:meta");
      const changesStatus = input.status !== undefined && input.status !== existing.status;
      const changesPhase = input.phaseId !== undefined && input.phaseId !== existing.phaseId;
      const changesAssignee = input.assigneeId !== undefined && input.assigneeId !== existing.assigneeId;
      if (context.actor.kind === "AGENT" && (changesStatus || changesPhase || changesAssignee) &&
          (existing.status === "BACKLOG" || existing.status === "REFINING") && await repositories.tasks.isImported(taskId)) {
        throw new ForbiddenError("A person must review the imported issue before changing its status, phase, or assignee");
      }
      if (input.criterionProof) assertTokenScope(context, "task:update:status");
      if (input.criterionReview && !context.actor.credentialRunId) assertTokenScope(context, "task:gate:approve");
      const criteria = await changeCriteria(repositories, existing, context, input, this.now(), this.newId);
      if (input.status) {
        const project = await repositories.projects.findById(existing.projectId);
        if (!project) throw new NotFoundError("Project");
        this.assertStatusAvailable(project.availableStatuses, input.status);
        if (context.actor.kind === "AGENT" && input.status === TASK_CLAIM_TARGET_STATUS && TASK_CLAIM_SOURCE_STATUSES.includes(existing.status as (typeof TASK_CLAIM_SOURCE_STATUSES)[number])) {
          const resolutionStatuses = project.dependencyResolutionStatuses ?? DEFAULT_DEPENDENCY_RESOLUTION_STATUSES;
          const blockers = (await repositories.dependencies.listForTask(existing.id)).filter((dependency) => !resolutionStatuses.includes(dependency.status as (typeof resolutionStatuses)[number]));
          if (blockers.length) throw new ValidationError(`Task is blocked by incomplete dependencies: ${blockers.map((dependency) => `${dependency.projectKey}-${dependency.number} (${dependency.status})`).join(", ")}`);
        }
        if (context.actor.kind === "AGENT") await this.assertAgentHandoff(repositories, context, project, { ...existing, criteria }, input);
      }
      if (context.actor.kind === "AGENT" && existing.pullRequestUrl && input.pullRequestUrl !== undefined && !input.pullRequestUrl) {
        const project = await repositories.projects.findById(existing.projectId);
        if (project && requiresDiff(project.reviewPolicy)) throw new ValidationError("Only a person can unlink a pull request under review policy");
      }
      await this.validateRelations(repositories, existing.projectId, taskId, input, existing.assigneeId);
      const { tags, dependencyIds, runId, acceptanceCriteria, criterionProof, criterionReview, ...changes } = input;
      const fields = acceptanceCriteria || criterionProof || criterionReview ? { ...changes, criteria } : changes;
      const now = this.now();
      if ((input.pullRequestUrl !== undefined && input.pullRequestUrl !== existing.pullRequestUrl) || (input.branch !== undefined && input.branch !== existing.branch)) {
        const gate = await repositories.gates?.findByTask(taskId);
        if (gate) {
          await repositories.gates.invalidateApprovals(taskId);
          await repositories.gates.save({ ...gate, approvals: [], approvedHeadSha: null, approvedById: null, approvedAt: null, mergedHeadSha: null, mergedById: null, mergedAt: null, delivery: null, updatedAt: now });
        }
      }
      const task = Object.keys(fields).length ? await repositories.tasks.update(taskId, fields) : existing;
      if (!Object.keys(fields).length) await repositories.tasks.update(taskId, { updatedAt: now });
      await this.replaceMetadata(repositories, { ...task, updatedAt: now }, tags, dependencyIds, now);
      await repositories.activity.record({ projectId: existing.projectId, taskId, actorId: context.actor.userId, action: "task.updated", metadata: input });
      const assigneeChanged = input.assigneeId !== undefined && input.assigneeId !== existing.assigneeId;
      if (assigneeChanged && input.assigneeId && input.assigneeId !== context.actor.userId) await this.notify(repositories, input.assigneeId, { ...existing, ...task, title: input.title ?? existing.title }, context, "TASK_ASSIGNED", "Task assigned to you");
      const reviewStatuses = new Set<TaskStatus>(TASK_REVIEW_STATUSES);
      if (input.status && reviewStatuses.has(input.status) && !reviewStatuses.has(existing.status) && existing.creatorId !== context.actor.userId) await this.notify(repositories, existing.creatorId, { ...existing, ...task, title: input.title ?? existing.title }, context, "REVIEW_REQUESTED", "Review requested");
      const automated = await this.automationEngine.apply(repositories, context, existing, { ...task, updatedAt: now }, "TASK_UPDATED");
      await revokeMergeOnCancellation(repositories, context, existing, automated, now);
      if (automated.criteria?.length && (automated.status !== existing.status || input.status || acceptanceCriteria || criterionProof || criterionReview)) {
        const workflow = (await repositories.projects.findById(existing.projectId))?.agentWorkflow;
        if (automated.status !== existing.status && [workflow?.reviewHandoff ?? "READY_FOR_REVIEW", workflow?.reReview ?? "RE_REVIEW"].includes(automated.status)) await assertCriteria(repositories, automated, false);
        if (automated.status === (workflow?.approved ?? "APPROVED")) await assertCriteria(repositories, automated, true);
      }
      if (automated.status !== existing.status) {
        const project = await repositories.projects.findById(existing.projectId);
        const approvedStatus = project?.agentWorkflow?.approved ?? "APPROVED";
        if (project?.reviewPolicy && requiresDiff(project.reviewPolicy) && [approvedStatus, "APPROVED", "DONE"].includes(automated.status)) {
          const url = automated.pullRequestUrl;
          if (url) {
            const gate = await repositories.gates.findByTask(taskId);
            const confirmed = automated.pullRequestState === "MERGED" && (
              context.actor.kind === "HUMAN" ||
              (context.actor.tokenScopes?.includes("task:delivery:confirm") && input.pullRequestState === "MERGED" && existing.pullRequestUrl === url) ||
              (gate?.delivery?.pullRequestUrl === url && gate.delivery.status === "MERGED")
            );
            // Smithy signs the reviewed head after the workflow verdict. Only the gate certifies quorum.
            if (!confirmed && automated.status === "DONE") assertRisk(project.reviewPolicy, gate, url);
            else if (!confirmed) {
              const { blocked } = reviewRisk(project.reviewPolicy, gate, url);
              if (blocked) throw new ValidationError(blocked);
            }
          }
        }
        if (automated.status === approvedStatus) await assertVisualProofForTask(repositories, taskId);
      }
      const escalated = automated.status !== existing.status ? await this.escalateFixRequest(repositories, context, automated, assigneeChanged && context.actor.kind === "HUMAN") : null;
      if (escalated) {
        // The escalated agent alone gets the fix; a second webhook would start the weaker one too.
        await enqueueTaskStatusWebhook(repositories, escalated.task, existing.status, context, escalated.runId, this.newId, this.now);
        return await repositories.tasks.findById(automated.id) ?? escalated.task;
      }
      const reassigned = automated.assigneeId !== existing.assigneeId;
      const managedRole = automated.status !== existing.status || reassigned ? await managedHandOverRole(repositories, await repositories.projects.findById(existing.projectId), automated) : null;
      if (managedRole && !reassigned) return await repositories.tasks.findById(automated.id) ?? automated;
      if (automated.status !== existing.status || reassigned) {
        const project = await repositories.projects.findById(existing.projectId);
        const workflow = project?.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
        if (project?.reviewPolicy && providerPolicyEnabled(project.reviewPolicy)
          && [workflow.reviewHandoff, workflow.reReview].includes(automated.status)
          && automated.assignee?.kind !== "HUMAN") {
          const explicit = input.assigneeId && input.assigneeId === automated.assigneeId && context.actor.kind === "HUMAN"
            && (context.actor.role === "ADMIN" || project.ownerId === context.actor.userId);
          const routed = await this.routeReview(repositories, context, project, automated, managedRole,
            explicit ? { overrideAgentId: input.assigneeId!, requiredSkills: [] } : undefined, true);
          if (routed.status !== existing.status && routed.assignee?.kind === "AGENT" && routed.assigneeId !== context.actor.userId) {
            await enqueueTaskStatusWebhook(repositories, routed, existing.status, context, runId ?? null, this.newId, this.now);
          }
          return routed;
        }
      }
      if (managedRole && automated.assigneeId !== context.actor.userId) await recordHandOver(repositories, automated, managedRole, this.now());
      if (assigneeChanged && input.assigneeId && input.assigneeId !== context.actor.userId) await enqueueTaskAssignedWebhook(repositories, { ...task, assigneeId: input.assigneeId }, context, this.newId, this.now);
      if (automated.status !== existing.status && automated.assigneeId !== context.actor.userId) await enqueueTaskStatusWebhook(repositories, automated, existing.status, context, runId ?? null, this.newId, this.now);
      return repositories.tasks.findById ? await repositories.tasks.findById(automated.id) ?? automated : automated;
    }, (error) => this.persistAutomationFailure(error)), this.now, this.newId);
  }

  async claimTask(context: ProjectContext, options?: { phaseId?: string | null; priority?: string; runId?: string | null }) {
    return this.unitOfWork.run(async (repositories) => {
      assertTokenScope(context, "task:claim");
      const project = await this.assertProjectAccess(repositories, context);
      if (options?.runId && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(options.runId)) throw new ValidationError("runId must be a valid UUID");
      const run = options?.runId ? await repositories.runs.findById(options.runId) : null;
      if (options?.runId && (!run || run.projectId !== context.projectId)) throw new ValidationError("runId must reference a run in this project");
      if (run?.kind === "PLAN") throw new ValidationError("Planning runs cannot claim implementation tasks");
      if (run && !["PENDING", "FAILED"].includes(run.status)) throw new ValidationError("runId must reference a pending or retryable run");
      if (!project.availableStatuses.includes(TASK_CLAIM_TARGET_STATUS)) {
        throw new ValidationError(`Task claiming requires ${TASK_CLAIM_TARGET_STATUS} to be enabled as the claim target. Enable it in project settings before claiming tasks.`);
      }
      const sourceStatuses = TASK_CLAIM_SOURCE_STATUSES.filter((status) => project.availableStatuses.includes(status));
      if (!sourceStatuses.length) {
        throw new ValidationError(`Task claiming requires at least one claim source status (${TASK_CLAIM_SOURCE_STATUSES.join(", ")}) to be enabled. Enable one in project settings before claiming tasks.`);
      }
      const task = await repositories.tasks.claimNext(context.projectId, context.actor.userId, { sourceStatuses, targetStatus: TASK_CLAIM_TARGET_STATUS, dependencyResolutionStatuses: [...(project.dependencyResolutionStatuses ?? DEFAULT_DEPENDENCY_RESOLUTION_STATUSES)] }, { ...options, taskId: run?.taskId });
      if (!task) throw new NotFoundError("No unclaimed tasks match the given criteria");
      await repositories.activity.record({ projectId: task.projectId, taskId: task.id, actorId: context.actor.userId, action: "task.claimed" });
      if (task.assigneeId !== context.actor.userId) await enqueueTaskStatusWebhook(repositories, task, task.previousStatus ?? "TODO", context, options?.runId ?? null, this.newId, this.now);
      return task;
    });
  }

  private async routeReview(repositories: RepositorySet, context: RequestContext, project: ProjectEntity, task: TaskEntity,
    managedRole: Awaited<ReturnType<typeof managedHandOverRole>>, input?: AgentRoutingRequest, updating = false) {
    const now = this.now();
    const members = (await repositories.memberships.list(project.id)).filter(member => member.kind === "AGENT");
    const counts = await repositories.tasks.activeAssignmentCounts(members.map(member => member.id));
    const candidates: string[] = [];
    const busyAgents: string[] = [];
    const waiting: string[] = [];
    for (const member of members.sort(byWorkload(counts))) {
      if (input?.overrideAgentId && member.id !== input.overrideAgentId) continue;
      if (member.id === project.managementPolicy?.managerAgentId || member.id === project.managementPolicy?.implementerAgentId) continue;
      const profile = member.capabilityProfile;
      if (!profile && input?.requiredSkills?.length) continue;
      if (profile && !supportsTask(member, task, normalizeRepository(project.repoUrl ?? "") ?? "", input?.requiredSkills ?? [])) continue;
      const busy = profile && (counts.get(member.id) ?? 0) - Number(member.id === task.assigneeId) >= profile.maxConcurrency;
      if ((member.cooldownUntil && member.cooldownUntil > now) || await agentUnavailableReason(repositories, project, member.id)) {
        waiting.push(member.id);
        continue;
      }
      if (busy) busyAgents.push(member.id);
      else if (member.id === task.assigneeId) candidates.unshift(member.id);
      else candidates.push(member.id);
    }
    const choice = await chooseReviewer(repositories, project.id, project.reviewPolicy, await repositories.runs.listForTask(task.id),
      [...candidates, ...busyAgents, ...waiting], input?.overrideAgentId);
    if (choice && waiting.includes(choice.id)) {
      // Leave dispatch and both webhooks to the manager once the reviewer returns.
      if (managedRole) return repositories.tasks.update(task.id, { assigneeId: null });
      const message = "Review is waiting because the selected reviewer is unavailable. Retry routing when they return or choose another reviewer.";
      await postTaskNote(repositories, context, task.id, message, now, this.newId);
      await this.notify(repositories, project.ownerId, task, context, "REVIEW_REQUESTED", message);
      return repositories.tasks.update(task.id, { assigneeId: project.ownerId });
    }
    if (!choice) {
      if (input?.overrideAgentId) throw new ValidationError("The requested reviewer is unavailable or does not meet the project review policy");
      await postTaskNote(repositories, context, task.id, providerHold, now, this.newId);
      await this.notify(repositories, project.ownerId, task, context, "REVIEW_REQUESTED", providerHold);
      return repositories.tasks.update(task.id, { assigneeId: project.ownerId, ...(project.availableStatuses.includes("PENDING_DECISION") ? { status: "PENDING_DECISION" } : {}) });
    }
    if (!updating && input && choice.id === task.assigneeId) return task;
    if (choice.fallback) await postTaskNote(repositories, context, task.id, providerFallback, now, this.newId);
    const routed = await repositories.tasks.update(task.id, { assigneeId: choice.id });
    if (managedRole) await recordHandOver(repositories, routed, managedRole, now);
    await enqueueTaskAssignedWebhook(repositories, routed, context, this.newId, this.now);
    return routed;
  }

  async routeTask(context: RequestContext, taskId: string, input: AgentRoutingRequest) {
    return this.unitOfWork.run(async (repositories) => {
      const existing = await this.requireTask(repositories, taskId);
      const project = await this.assertProjectAccess(repositories, context, existing.projectId);
      if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId)) throw new ForbiddenError("Only the project owner or an administrator can route tasks");

      const workflow = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
      if (project.reviewPolicy && providerPolicyEnabled(project.reviewPolicy) && [workflow.reviewHandoff, workflow.reReview].includes(existing.status)) {
        if (existing.assignee?.kind === "HUMAN" && !input.overrideAgentId) throw new ConflictError("Task is already assigned to a person");
        const task = await this.routeReview(repositories, context, project, existing, await managedHandOverRole(repositories, project, existing), input);
        return { task, selectedAgentId: task.assigneeId!, override: Boolean(input.overrideAgentId), duplicate: task.assigneeId === existing.assigneeId };
      }
      if (input.overrideAgentId) {
        const agent = await repositories.users.findById(input.overrideAgentId);
        if (!agent || agent.kind !== "AGENT" || !(await repositories.memberships.isMember(project.id, agent.id))) throw new ValidationError("Override agent must be an agent identity in this project");
        const duplicate = existing.assigneeId === agent.id;
        const task = duplicate ? existing : await repositories.tasks.update(existing.id, { assigneeId: agent.id });
        if (!duplicate) {
          await repositories.activity.record({ projectId: project.id, taskId, actorId: context.actor.userId, action: "task.routing_overridden", metadata: { selectedAgentId: agent.id } });
          await this.notify(repositories, agent.id, task, context, "TASK_ASSIGNED", "Task routed to you");
          await enqueueTaskAssignedWebhook(repositories, task, context, this.newId, this.now);
        }
        return { task, selectedAgentId: agent.id, override: true, duplicate };
      }

      if (existing.assigneeId) {
        const assigned = await repositories.users.findById(existing.assigneeId);
        if (assigned?.kind === "AGENT") return { task: existing, selectedAgentId: assigned.id, override: false, duplicate: true };
        throw new ConflictError("Task is already assigned. Clear the assignee or use an operator override.");
      }
      if (!project.repoUrl) throw new ValidationError("Automatic routing requires a project repository URL");
      const repository = normalizeRepository(project.repoUrl);
      if (!repository) throw new ValidationError("Automatic routing could not normalize the project repository URL");
      const projectAgents = (await repositories.memberships.list(project.id)).filter((member) => member.kind === "AGENT");
      const invalidProfileCount = projectAgents.filter((member) => member.capabilityProfileError).length;
      const members = projectAgents.filter((member) => member.capabilityProfile);
      const counts = await repositories.tasks.activeAssignmentCounts(members.map((member) => member.id));
      const requiredSkills = input.requiredSkills ?? [];
      const now = this.now();
      const candidates = members.filter((member) => acceptsTask(member, existing, repository, requiredSkills, counts.get(member.id) ?? 0, now)).sort(byWorkload(counts));
      if (!candidates.length) throw new ValidationError(`No available agent matches repository ${repository}, task type ${existing.type}, required skills [${requiredSkills.join(", ") || "none"}], and remaining capacity. Update an agent capability profile or use an operator override.${invalidProfileCount ? ` ${invalidProfileCount} stored agent profile${invalidProfileCount === 1 ? " is" : "s are"} invalid and must be saved again by an administrator.` : ""}`);

      for (const candidate of candidates) {
        const result = await repositories.tasks.assignIfCapacity(existing.id, candidate.id, candidate.capabilityProfile!.maxConcurrency);
        if (result === "AT_CAPACITY") continue;
        if (result === "TASK_TAKEN") {
          const task = await this.requireTask(repositories, taskId);
          if (!task.assigneeId) continue;
          return { task, selectedAgentId: task.assigneeId, override: false, duplicate: true };
        }
        const task = await this.requireTask(repositories, taskId);
        const duplicate = result === "ALREADY_ASSIGNED";
        if (!duplicate) {
          await repositories.activity.record({ projectId: project.id, taskId, actorId: context.actor.userId, action: "task.auto_routed", metadata: { selectedAgentId: candidate.id, candidateCount: candidates.length, requiredSkills, repository, workload: counts.get(candidate.id) ?? 0, maxConcurrency: candidate.capabilityProfile!.maxConcurrency, policy: "workload,name,id" } });
          await this.notify(repositories, candidate.id, task, context, "TASK_ASSIGNED", "Task routed to you");
          await enqueueTaskAssignedWebhook(repositories, task, context, this.newId, this.now);
        }
        return { task, selectedAgentId: candidate.id, override: false, duplicate };
      }
      throw new ConflictError("Matching agents reached capacity during routing. Retry the request or use an operator override.");
    });
  }

  async delete(context: RequestContext, taskId: string) {
    return this.unitOfWork.run(async (repositories) => {
      assertTokenScope(context, "task:delete");
      const task = await this.requireTask(repositories, taskId);
      await this.assertProjectAccess(repositories, context, task.projectId);
      await repositories.tasks.delete(taskId);
    });
  }

  async addUpdate(context: RequestContext, taskId: string, body: string): Promise<TaskUpdateEntity> {
    return this.unitOfWork.run(async (repositories) => {
      assertTokenScope(context, "task:update:notes");
      const task = await this.requireTask(repositories, taskId);
      await this.assertProjectAccess(repositories, context, task.projectId);
      const now = this.now();
      const update: TaskUpdateEntity = { id: this.newId(), taskId, authorId: context.actor.userId, body, createdAt: now, updatedAt: now };
      await repositories.updates.create(update);
      await repositories.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.note_added" });
      const recipients = new Set([task.creatorId, task.assigneeId].filter((id): id is string => Boolean(id && id !== context.actor.userId)));
      for (const recipientId of recipients) await repositories.notifications.notify({ userId: recipientId, projectId: task.projectId, taskId, type: "TASK_UPDATED", title: "New task update", message: `${context.actor.name ?? "A teammate"} posted an update on “${task.title}”.` });
      if (task.assigneeId !== context.actor.userId) await this.enqueueUpdateWebhook(repositories, task, update, context);
      return { ...update, author: await repositories.users.findById(update.authorId) ?? undefined };
    });
  }

  async listUpdates(context: RequestContext, taskId: string, page: PageRequest) {
    return this.unitOfWork.run(async (repositories) => { const task = await this.requireTask(repositories, taskId); await this.assertProjectAccess(repositories, context, task.projectId); return repositories.updates.listForTask(taskId, page); });
  }

  async listTags(context: ProjectContext) {
    return this.unitOfWork.run(async (repositories) => { await this.assertProjectAccess(repositories, context); return repositories.tags.listForProject(context.projectId); });
  }

  private async assertProjectAccess(repositories: RepositorySet, context: RequestContext, projectId?: string) {
    const target = projectId ?? (context as ProjectContext).projectId;
    const project = await repositories.projects.findById(target);
    if (!project) throw new NotFoundError("Project");
    if (context.actor.role !== "ADMIN" && !(await repositories.memberships.isMember(target, context.actor.userId))) throw new ForbiddenError("You are not a member of this project");
    return project;
  }

  private assertStatusAvailable(availableStatuses: TaskStatus[], status: TaskStatus) {
    if (!availableStatuses.includes(status)) throw new ValidationError(`Status ${status} is not available in this project`);
  }

  /** An agent handing work to review, or a fix to re-review, must prove it with its own running run. */
  private async assertAgentHandoff(repositories: RepositorySet, context: RequestContext, project: ProjectEntity, existing: TaskEntity, input: TaskUpdateInput) {
    const { reviewHandoff, reviewStart, reReview } = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
    if (input.status !== reviewHandoff && input.status !== reReview) return;
    // Reviewers repeat the current status to start a re-review, and may start a review in a status that doubles as the re-review one.
    if (input.status === existing.status || (input.status === reviewStart && existing.status === reviewHandoff)) return;
    // Only the requesting run's evidence counts, so never fall back to another run of the same agent.
    const boundRunId = context.actor.credentialRunId;
    if (boundRunId && input.runId && input.runId.toLowerCase() !== boundRunId) throw new ValidationError(`Review handoff names run ${input.runId}, but this credential belongs to run ${boundRunId}. Use the credential's own runId, or leave it out.`);
    const requestedRunId = boundRunId ?? input.runId?.toLowerCase();
    const candidates = (await repositories.runs.listForTask(existing.id)).filter((item) => item.status === "RUNNING" && item.leaseOwner === context.actor.userId && ["IMPLEMENTATION", "FIX"].includes(item.kind) && (!requestedRunId || item.id === requestedRunId));
    if (candidates.length > 1) throw new ValidationError(`Review handoff requires a runId because you have ${candidates.length} running runs on this task: ${candidates.map((item) => `${item.id} (${item.kind})`).join(", ")}. Send the runId of the run that did this work.`);
    const run = candidates[0];
    const required = "Review handoff requires published branch, head SHA, and pull request evidence";
    if (!run) throw new ValidationError(`${required} from your own running IMPLEMENTATION or FIX run on this task. Create one with POST /api/tasks/${existing.id}/runs, claim it with POST /api/runs/:id/claim, and save a PUBLISHED handoff first.`);
    const handoff = await repositories.handoffs.findByRun(run.id);
    if (!handoff || handoff.status !== "PUBLISHED" || !handoff.branch || !handoff.headSha || !handoff.branchPublished || !handoff.pullRequestUrl || !handoff.pullRequestState) throw new ValidationError(`${required}. Save a PUBLISHED handoff with PUT /api/runs/${run.id}/handoff first.`);
    const shown = { ...existing, ...input };
    if (shown.branch !== handoff.branch || shown.pullRequestUrl !== handoff.pullRequestUrl || !shown.pullRequestTitle?.trim() || !shown.pullRequestState) throw new ValidationError(`Review handoff requires the task to show the branch and pull request URL, title, and state from the run's handoff. Save it again with PUT /api/runs/${run.id}/handoff, and do not change those fields in this request.`);
    await assertCriteria(repositories, existing, false, handoff.headSha);
    await assertHandoffProof(repositories, run.id, handoff.headSha);
  }

  private async requireTask(repositories: RepositorySet, taskId: string) { const task = await repositories.tasks.findById(taskId); if (!task) throw new NotFoundError("Task"); return task; }

  private async validateRelations(repositories: RepositorySet, projectId: string, taskId: string | null, input: Partial<TaskCreateInput & TaskUpdateInput>, currentAssigneeId: string | null = null) {
    if (input.assigneeId && !(await repositories.memberships.isMember(projectId, input.assigneeId))) throw new ValidationError("Assignee is not a project member");
    const assignee = input.assigneeId ? await repositories.users.findById(input.assigneeId) : null;
    if (assignee?.kind === "INTEGRATION") throw new ValidationError("Tasks cannot be assigned to a read-only integration");
    if (assignee?.deactivatedAt && assignee.id !== currentAssigneeId) throw new ValidationError("Tasks cannot be assigned to a deactivated person");
    if (input.parentId) { const parent = await repositories.tasks.findById(input.parentId); if (!parent || parent.projectId !== projectId) throw new ValidationError("Parent task is not in this project"); if (taskId && await this.parentCycle(repositories, taskId, input.parentId)) throw new ValidationError("Parent relationship would create a cycle"); }
    if (input.phaseId) { const phase = await repositories.phases.findById(input.phaseId); if (!phase || phase.projectId !== projectId) throw new ValidationError("Phase is not in this project"); }
    if (input.dependencyIds !== undefined) { for (const dependencyId of new Set(input.dependencyIds)) { const dependency = await repositories.tasks.findById(dependencyId); if (!dependency || dependency.projectId !== projectId) throw new ValidationError("Dependency is not in this project"); if (taskId && dependencyId === taskId) throw new ValidationError("A task cannot depend on itself"); if (taskId && await this.dependencyCycle(repositories, dependencyId, taskId, new Set())) throw new ValidationError("Dependency relationship would create a cycle"); } }
  }

  private async parentCycle(repositories: RepositorySet, taskId: string, parentId: string): Promise<boolean> { let cursor: string | null = parentId; const seen = new Set<string>(); while (cursor) { if (cursor === taskId) return true; if (seen.has(cursor)) return true; seen.add(cursor); cursor = (await repositories.tasks.findById(cursor))?.parentId ?? null; } return false; }

  private async dependencyCycle(repositories: RepositorySet, cursor: string, target: string, seen: Set<string>): Promise<boolean> { if (cursor === target) return true; if (seen.has(cursor)) return false; seen.add(cursor); const dependencies = await repositories.dependencies.listForTask(cursor); for (const dependency of dependencies) if (await this.dependencyCycle(repositories, dependency.dependsOnTaskId, target, seen)) return true; return false; }

  private async replaceMetadata(repositories: RepositorySet, task: TaskEntity, tags: string[] | undefined, dependencyIds: string[] | undefined, now: string) { if (tags !== undefined) await repositories.tags.replaceForTask(task.id, task.projectId, tags, now); if (dependencyIds !== undefined) await repositories.dependencies.replaceForTask(task.id, dependencyIds, now); }

  private async notify(repositories: RepositorySet, userId: string, task: TaskEntity, context: RequestContext, type: string, title: string) { await repositories.notifications.notify({ userId, projectId: task.projectId, taskId: task.id, type, title, message: `${context.actor.name ?? "A teammate"} updated “${task.title}”.` }); }

  /** Returns the dispatched fix when the project escalates it, or null to continue with normal routing. */
  private async escalateFixRequest(repositories: RepositorySet, context: RequestContext, task: TaskEntity, operatorChoseAssignee: boolean) {
    const project = await repositories.projects.findById(task.projectId);
    if (!project?.escalationPolicy) return null;
    const workflow = project.agentWorkflow;
    const fixStatus = workflow?.fixNeeded ?? "FIX_NEEDED";
    // A workflow that reuses its implementation statuses for fixes cannot tell the two apart here.
    if (task.status !== fixStatus || fixStatus === workflow?.implementationQueue || fixStatus === workflow?.implementationStart) return null;
    // The manager upgrades the model once it has given the fix to the implementer; the reviewer may still be assigned here.
    if (!project.escalationPolicy.agentId && await managedHandOverRole(repositories, project, task)) return null;
    // Normal routing never webhooks the actor, so a model-only policy has no run to upgrade.
    if (!project.escalationPolicy.agentId && task.assigneeId === context.actor.userId) return null;
    const escalation = await decideFixEscalation(repositories, project, task, await repositories.tasks.countStatusEntries(task.id, task.status), operatorChoseAssignee);
    if (!escalation) return null;
    const now = this.now();
    if (escalation.outcome === "FALLBACK") { await recordFixEscalation(repositories, context, task, escalation, null, now, this.newId); return null; }
    // At the cycle limit no run may start; let the normal path report it.
    const cycle = await repositories.runs.cycleState(task.id);
    if (cycle.count >= cycle.limit) return null;
    const run = await createFixRun(repositories, context, task, escalation, now, this.newId);
    const routed = task.assigneeId === escalation.agentId ? task : await repositories.tasks.update(task.id, { assigneeId: escalation.agentId });
    await recordFixEscalation(repositories, context, task, escalation, run.id, now, this.newId);
    return { task: routed, runId: run.id };
  }

  private async persistAutomationFailure(error: unknown) {
    if (!(error instanceof AutomationFailureError)) return;
    await this.unitOfWork.run(async (repositories) => {
      await repositories.activity.record(error.auditEvent);
    }).catch(() => undefined);
  }

  private async enqueueUpdateWebhook(repositories: RepositorySet, task: TaskEntity, update: TaskUpdateEntity, context: RequestContext) {
    if (!task.assigneeId) return;
    const assignee = await repositories.users.findById(task.assigneeId);
    if (!assignee || assignee.kind !== "AGENT" || !assignee.webhookUrl) return;
    const project = await repositories.projects.findById(task.projectId);
    const id = this.newId();
    const payload = {
      id,
      event: "task.update_added",
      task: {
        id: task.id, number: task.number, title: task.title,
        description: task.description, definitionOfDone: task.definitionOfDone,
        status: task.status, priority: task.priority, type: task.type,
        branch: task.branch, projectId: task.projectId,
        projectKey: project?.key, projectName: project?.name,
        assigneeId: task.assigneeId,
      },
      update: { id: update.id, body: update.body, authorId: update.authorId, createdAt: update.createdAt },
      postedBy: { id: context.actor.userId, name: context.actor.name },
      timestamp: update.createdAt,
    };
    await repositories.webhookDeliveries.create({ id, agentId: assignee.id, taskId: task.id, eventType: "task.update_added", payload: JSON.stringify(payload), status: "PENDING", attemptCount: 0, nextAttemptAt: update.createdAt, lockedUntil: null, lastAttemptAt: null, deliveredAt: null, failedAt: null, lastError: null, httpStatus: null, createdAt: update.createdAt, updatedAt: update.createdAt });
  }

}
