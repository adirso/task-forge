import { assertWorkAllowed } from "./work-pause.js";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { DEFAULT_AGENT_WORKFLOW, DEFAULT_DEPENDENCY_RESOLUTION_STATUSES, DEFAULT_PROJECT_REVIEW_POLICY, TASK_STATUSES, automationCreateSchema, projectUpdateSchema, agentWorkflowSchema, phaseBranchName, projectManagementPolicySchema, projectReviewPolicySchema, type AgentCapabilityProfile, type ProjectArchiveFilter } from "@taskforge/contracts";
import { AutomationApplicationService } from "./automation-service.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import type { ProjectContext, RequestContext } from "./context.js";
import type { PhaseEntity, ProjectEntity, UserEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";
import type { PhaseService, PhaseUpdateInput, ProjectCreateInput, ProjectService, UserService } from "./services.js";

const STUCK_THRESHOLD_MS = 4 * 60 * 60 * 1000;

async function projectAccess(repositories: RepositorySet, context: RequestContext, projectId: string) {
  const project = await repositories.projects.findById(projectId);
  if (!project) throw new NotFoundError("Project");
  if (context.actor.role !== "ADMIN" && !(await repositories.memberships.isMember(projectId, context.actor.userId))) throw new ForbiddenError("You are not a member of this project");
  return project;
}

/** Starting a phase can put agents to work, so a person who runs the project always makes that choice. */
function assertCanStartPhase(context: RequestContext, project: ProjectEntity) {
  if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId)) throw new ForbiddenError("Only the project owner or an administrator can start a phase");
}

function managedAgentIds(project: ProjectEntity) {
  const policy = project.managementPolicy;
  return policy ? [policy.managerAgentId, policy.implementerAgentId, policy.reviewerAgentId] : [];
}

/** Check the project as it would be saved, so a later workflow or review change cannot leave management unable to route work. */
async function assertManageable(repositories: RepositorySet, project: ProjectEntity) {
  if (!project.managementPolicy) return;
  const parsed = projectManagementPolicySchema.safeParse(project.managementPolicy);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid One Above All settings");
  const { managerAgentId, implementerAgentId, reviewerAgentId } = parsed.data;
  for (const [label, agentId] of [["manager", managerAgentId], ["implementer", implementerAgentId], ["reviewer", reviewerAgentId]] as const) {
    const agent = await repositories.users.findById(agentId);
    if (!agent || agent.kind !== "AGENT" || !(await repositories.memberships.isMember(project.id, agentId))) throw new ValidationError(`The One Above All ${label} must be an agent member of this project`);
    if (label !== "manager" && !(await repositories.users.getWebhookConfiguration(agentId))?.webhookUrl) throw new ValidationError(`The One Above All ${label} needs a webhook URL to receive work`);
  }
  if (!project.agentWorkflow) throw new ValidationError("One Above All needs the agent workflow; enable it, or turn One Above All off first");
  const { implementationQueue, reviewHandoff, fixNeeded, reReview } = project.agentWorkflow;
  if (new Set([implementationQueue, reviewHandoff, fixNeeded, reReview]).size !== 4) throw new ValidationError("One Above All needs different statuses for the implementation queue, review handoff, fix needed, and re-review");
  const { allowedReviewerAgentIds, requiredReviewerCount } = project.reviewPolicy;
  if (requiredReviewerCount !== 1) throw new ValidationError("One Above All supports one required reviewer");
  if (allowedReviewerAgentIds.length && !allowedReviewerAgentIds.includes(reviewerAgentId)) throw new ValidationError("The review policy must allow the One Above All reviewer");
  // Agents that publish a fix cannot approve the task, so this pairing would always get stuck in re-review.
  if (project.escalationPolicy?.agentId === reviewerAgentId) throw new ValidationError("The One Above All reviewer cannot also be the escalation agent");
}

export class ProjectApplicationService implements ProjectService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now: () => string = () => new Date().toISOString(), private readonly newId: () => string = randomUUID) {}
  async list(context: RequestContext, archived: ProjectArchiveFilter = "active") { return this.unitOfWork.run((repositories) => repositories.projects.listAccessible(context.actor.userId, context.actor.role === "ADMIN", archived)); }
  async get(context: ProjectContext) { return this.unitOfWork.run(async (repositories) => { const project = await projectAccess(repositories, context, context.projectId); const members = await repositories.memberships.list(context.projectId); return { ...project, members: members.map((member) => ({ ...member, projectRole: member.id === project.ownerId ? "OWNER" as const : "MEMBER" as const })) }; }); }
  async create(context: RequestContext, input: ProjectCreateInput) {
    return this.unitOfWork.run(async (r) => {
      const { sourceProjectId, ...details } = input;
      const source = sourceProjectId ? await projectAccess(r, context, sourceProjectId) : null;
      if (source && context.actor.role !== "ADMIN" && source.ownerId !== context.actor.userId) throw new ForbiddenError("Only the project owner or an administrator can copy a project");
      if (await r.projects.findByKey(input.key)) throw new ConflictError(`Project key ${input.key} is already in use`);
      if ((await r.projects.listAccessible(context.actor.userId, context.actor.role === "ADMIN")).some((project) => project.name.trim().toLowerCase() === input.name.trim().toLowerCase())) throw new ConflictError("Project name is already in use");
      const now = this.now();
      const project: ProjectEntity = { ...details, sortOrder: await r.projects.allocateSortOrder(), availableStatuses: [...TASK_STATUSES], defaultStatus: "TODO", agentWorkflow: { ...DEFAULT_AGENT_WORKFLOW }, hiddenEmptyStatuses: [...TASK_STATUSES], mergeTarget: "main", dependencyResolutionStatuses: [...DEFAULT_DEPENDENCY_RESOLUTION_STATUSES], reviewPolicy: { ...DEFAULT_PROJECT_REVIEW_POLICY, allowedReviewerAgentIds: [] }, escalationPolicy: null, managementPolicy: null, id: this.newId(), ownerId: source?.ownerId ?? context.actor.userId, archivedAt: null, createdAt: now, updatedAt: now };
      if (source) {
        // Management stays off in a copy, so agents never start work there unasked.
        Object.assign(project, structuredClone({ availableStatuses: source.availableStatuses, defaultStatus: source.defaultStatus, agentWorkflow: source.agentWorkflow, hiddenEmptyStatuses: source.hiddenEmptyStatuses, mergeTarget: source.mergeTarget, dependencyResolutionStatuses: source.dependencyResolutionStatuses, reviewPolicy: source.reviewPolicy, escalationPolicy: source.escalationPolicy ?? null }));
        const parsed = projectUpdateSchema.safeParse(project);
        if (!parsed.success || !project.availableStatuses.includes(project.defaultStatus) || project.hiddenEmptyStatuses.some((status) => !project.availableStatuses.includes(status)) || (project.agentWorkflow && Object.values(project.agentWorkflow).some((status) => !project.availableStatuses.includes(status)))) throw new ValidationError("Source project has invalid status configuration; fix it before copying");
      }
      await r.projects.create(project);
      // Integrations are granted access project by project, so a copy never inherits it.
      const members = source ? (await r.memberships.list(source.id)).filter((member) => member.kind !== "INTEGRATION" && !member.deactivatedAt) : [];
      const memberIds = new Set(members.map((member) => member.id));
      memberIds.add(project.ownerId);
      memberIds.add(context.actor.userId);
      for (const userId of memberIds) await r.memberships.add(project.id, userId, userId === project.ownerId ? "OWNER" : "MEMBER");
      for (const id of project.reviewPolicy.allowedReviewerAgentIds) {
        if (!memberIds.has(id) || (await r.users.findById(id))?.kind !== "AGENT") throw new ValidationError("Source project has an invalid allowed reviewer");
      }
      const phaseId = this.newId();
      await r.phases.create({ id: phaseId, projectId: project.id, number: 1, goal: "Plan and deliver the first project milestone.", isActive: true, createdAt: now, updatedAt: now });
      if (source) {
        const activePhase = await r.phases.findActive(source.id);
        for (const original of await r.automations.listForProject(source.id)) {
          const parsed = automationCreateSchema.safeParse(original);
          if (!parsed.success) throw new ValidationError(`Automation "${original.name}" has invalid configuration`);
          const rule = parsed.data;
          if (rule.actorType === "USER" && (!rule.actorId || !memberIds.has(rule.actorId))) throw new ValidationError(`Automation "${rule.name}" references an actor outside the copied members`);
          for (const item of [...rule.conditions, ...rule.actions]) {
            if ("valueType" in item && item.field === "phaseId" && !["static", "null"].includes(item.valueType)) throw new ValidationError(`Automation "${rule.name}" must use a fixed phase or clear the phase`);
            if ("valueType" in item && ["actor", "null"].includes(item.valueType)) continue;
            for (const key of ["value", "fromValue"] as const) {
              if (!(key in item)) continue;
              const reference = key === "value" ? item.value : "fromValue" in item ? item.fromValue : null;
              if (!reference) continue;
              if (item.field === "assigneeId" && !("valueType" in item && ["actor", "null"].includes(item.valueType)) && !memberIds.has(reference)) throw new ValidationError(`Automation "${rule.name}" references an assignee outside the copied members`);
              if (item.field === "phaseId") {
                if (reference !== activePhase?.id) throw new ValidationError(`Automation "${rule.name}" references a non-active phase; update it before copying`);
                if (key === "value") item.value = phaseId;
                else if ("fromValue" in item) item.fromValue = phaseId;
              }
            }
          }
          // Reuse validation and persistence within this transaction, without nesting transactions.
          await new AutomationApplicationService({ run: (work) => work(r) }, this.now).create({ ...context, projectId: project.id }, rule);
        }
      }
      return project;
    });
  }
  async update(context: ProjectContext, input: Partial<Pick<ProjectEntity, "name" | "description" | "repoUrl" | "localRepoPath" | "color" | "availableStatuses" | "defaultStatus" | "agentWorkflow" | "hiddenEmptyStatuses" | "mergeTarget" | "dependencyResolutionStatuses" | "reviewPolicy" | "escalationPolicy" | "managementPolicy">>) { return this.unitOfWork.run(async (repositories) => {
    const project = await projectAccess(repositories, context, context.projectId);
    let changes = input;
    const changesStatusConfiguration = input.availableStatuses !== undefined || input.defaultStatus !== undefined || input.agentWorkflow !== undefined || input.hiddenEmptyStatuses !== undefined || input.mergeTarget !== undefined || input.dependencyResolutionStatuses !== undefined || input.reviewPolicy !== undefined || input.escalationPolicy !== undefined || input.managementPolicy !== undefined;
    if (changesStatusConfiguration && context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId) throw new ForbiddenError("Only the project owner or an administrator can manage project workflow settings");
    if (input.reviewPolicy) {
      const parsed = projectReviewPolicySchema.safeParse(input.reviewPolicy);
      if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid review policy");
      for (const reviewerId of new Set([...parsed.data.allowedReviewerAgentIds, ...(parsed.data.protectedPaths ?? []).flatMap(rule => rule.reviewerAgentId ? [rule.reviewerAgentId] : [])])) {
        const reviewer = await repositories.users.findById(reviewerId);
        if (!reviewer || reviewer.kind !== "AGENT" || !(await repositories.memberships.isMember(project.id, reviewerId))) throw new ValidationError("Allowed reviewers must be agent members of this project");
      }
    }
    if (input.escalationPolicy?.agentId) {
      const target = await repositories.users.findById(input.escalationPolicy.agentId);
      if (!target || target.kind !== "AGENT" || !(await repositories.memberships.isMember(project.id, target.id))) throw new ValidationError("The escalation target must be an agent member of this project");
    }
    const availableStatuses = input.availableStatuses ?? project.availableStatuses;
    const configuredHidden = input.hiddenEmptyStatuses ?? project.hiddenEmptyStatuses ?? project.availableStatuses;
    const hiddenEmptyStatuses = input.availableStatuses && input.hiddenEmptyStatuses === undefined ? configuredHidden.filter((status) => availableStatuses.includes(status)) : configuredHidden;
    const unavailableHidden = hiddenEmptyStatuses.filter((status) => !availableStatuses.includes(status));
    if (unavailableHidden.length) throw new ValidationError(`Hide-empty statuses must be enabled in this project: ${unavailableHidden.join(", ")}`);
    if (input.availableStatuses && input.hiddenEmptyStatuses === undefined) changes = { ...changes, hiddenEmptyStatuses };
    const defaultStatus = input.defaultStatus ?? project.defaultStatus;
    if (!availableStatuses.length) throw new ValidationError("At least one task status must be available");
    if (!availableStatuses.includes(defaultStatus)) throw new ValidationError("The default status must be available in this project");
    const workflow = input.agentWorkflow !== undefined ? input.agentWorkflow : project.agentWorkflow;
    if (workflow !== undefined && workflow !== null) {
      const parsed = agentWorkflowSchema.safeParse(workflow);
      if (!parsed.success) throw new ValidationError("Agent workflow must define all eight workflow roles");
      const unavailable = Object.entries(parsed.data).filter(([, status]) => !availableStatuses.includes(status)).map(([role, status]) => `${role}=${status}`);
      if (unavailable.length) {
        if (input.agentWorkflow !== undefined) throw new ValidationError(`Enable these statuses before assigning workflow roles: ${unavailable.join(", ")}`);
        changes = { ...input, agentWorkflow: null };
      }
    }
    if (input.availableStatuses) {
      const unavailableInUse = (await repositories.tasks.listUsedStatuses(context.projectId)).filter((status) => !availableStatuses.includes(status));
      if (unavailableInUse.length) throw new ValidationError(`Move tasks out of ${unavailableInUse.join(", ")} before disabling those statuses`);
      const automationStatuses = (await repositories.automations.listForProject(context.projectId)).flatMap((automation) => [
        ...automation.conditions.filter((condition) => condition.field === "status").map((condition) => condition.value),
        ...automation.actions.filter((action) => action.field === "status").map((action) => action.value),
      ]).filter((status): status is string => Boolean(status));
      const unavailableInAutomation = [...new Set(automationStatuses.filter((status) => !availableStatuses.includes(status as ProjectEntity["defaultStatus"])))];
      if (unavailableInAutomation.length) throw new ValidationError(`Update automations using ${unavailableInAutomation.join(", ")} before disabling those statuses`);
    }
    if (changesStatusConfiguration) await assertManageable(repositories, { ...project, ...changes });
    return repositories.projects.update(context.projectId, changes);
  }); }
  async enableAgentWorkflow(context: ProjectContext) {
    return this.unitOfWork.run(async (repositories) => {
      const project = await projectAccess(repositories, context, context.projectId);
      if (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId) throw new ForbiddenError("Only the project owner or an administrator can enable the agent workflow");
      return repositories.projects.update(project.id, { availableStatuses: [...new Set([...project.availableStatuses, ...Object.values(DEFAULT_AGENT_WORKFLOW)])], agentWorkflow: { ...DEFAULT_AGENT_WORKFLOW } });
    });
  }
  async archive(context: ProjectContext) { return this.setArchived(context, true); }
  async restore(context: ProjectContext) { return this.setArchived(context, false); }
  // Archiving only flags the project; tasks, phases, statuses, and history are left untouched.
  private async setArchived(context: ProjectContext, archived: boolean) {
    return this.unitOfWork.run(async (repositories) => {
      const project = await projectAccess(repositories, context, context.projectId);
      if (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId) throw new ForbiddenError(`Only the project owner or an administrator can ${archived ? "archive" : "restore"} this project`);
      if (archived === Boolean(project.archivedAt)) return project;
      return repositories.projects.setArchivedAt(project.id, archived ? this.now() : null);
    });
  }
  async delete(context: ProjectContext) { return this.unitOfWork.run(async (repositories) => { const project = await projectAccess(repositories, context, context.projectId); if (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId) throw new ForbiddenError("Only the project owner or an administrator can delete this project"); await repositories.projects.delete(context.projectId); }); }
  async reorder(context: RequestContext, projectIds: string[]) { return this.unitOfWork.run(async (repositories) => { const accessible = await repositories.projects.listAccessible(context.actor.userId, context.actor.role === "ADMIN", "active"); const allowed = new Set(accessible.map((project) => project.id)); if (projectIds.length !== accessible.length || projectIds.some((id) => !allowed.has(id))) throw new ValidationError("Project order must include every active accessible project exactly once"); if (new Set(projectIds).size !== projectIds.length) throw new ValidationError("Project order contains duplicates"); await repositories.projects.reorder(projectIds); }); }
  async addMember(context: ProjectContext, userId: string, role: "OWNER" | "MEMBER") { return this.unitOfWork.run(async (repositories) => { const project = await projectAccess(repositories, context, context.projectId); if (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId) throw new ForbiddenError("Only the project owner or an administrator can manage members"); const user = await repositories.users.findById(userId); if (!user) throw new NotFoundError("User"); if (user.deactivatedAt) throw new ValidationError("Reactivate this person before adding them to a project"); if (role === "OWNER" && userId !== project.ownerId) throw new ValidationError("A project can only have its original owner"); if (!(await repositories.memberships.add(context.projectId, userId, userId === project.ownerId ? "OWNER" : role))) throw new ConflictError(`${user.name} is already a member of this project`); }); }
  async removeMember(context: ProjectContext, userId: string) { return this.unitOfWork.run(async (repositories) => { const project = await projectAccess(repositories, context, context.projectId); if (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId) throw new ForbiddenError("Only the project owner or an administrator can manage members"); if (userId === project.ownerId) throw new ValidationError("The project owner cannot be removed"); if (!(await repositories.memberships.isMember(context.projectId, userId))) throw new NotFoundError("Project member"); if (project.reviewPolicy.allowedReviewerAgentIds.includes(userId) || project.reviewPolicy.protectedPaths?.some(rule => rule.reviewerAgentId === userId)) throw new ValidationError("Remove this agent from the allowed reviewer policy before removing project membership"); if (project.escalationPolicy?.agentId === userId) throw new ValidationError("Choose another escalation agent before removing project membership"); if (managedAgentIds(project).includes(userId)) throw new ValidationError("Choose another One Above All agent, or turn it off, before removing project membership"); await repositories.tasks.unassignForProjectMember(context.projectId, userId); await repositories.memberships.remove(context.projectId, userId); }); }
}

export class PhaseApplicationService implements PhaseService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now: () => string = () => new Date().toISOString(), private readonly newId: () => string = randomUUID) {}
  async list(context: ProjectContext) { await this.unitOfWork.run((repositories) => projectAccess(repositories, context, context.projectId)); return this.unitOfWork.run((repositories) => repositories.phases.list(context.projectId)); }
  async create(context: ProjectContext, input: { number?: number; goal: string; isActive: boolean }) {
    return this.unitOfWork.run(async (repositories) => {
      const project = await projectAccess(repositories, context, context.projectId);
      if (input.isActive) assertCanStartPhase(context, project);
      const phases = await repositories.phases.list(context.projectId);
      const used = new Set(phases.map((phase) => phase.number));
      let number = input.number ?? Math.max(0, ...used) + 1;
      if (number > 10000) {
        number = 1;
        while (used.has(number)) number++;
        if (number > 10000) throw new ConflictError("No phase numbers are available");
      }
      if (used.has(number)) throw new ConflictError(`Phase number ${number} is already in use`);
      if (input.isActive) await repositories.phases.deactivateOthers(context.projectId);
      const now = this.now();
      return repositories.phases.create({ ...input, number, id: this.newId(), projectId: context.projectId, createdAt: now, updatedAt: now });
    });
  }
  async update(context: RequestContext, phaseId: string, { afterPhaseId, ...input }: PhaseUpdateInput) {
    return this.unitOfWork.run(async (repositories) => {
      const existing = await repositories.phases.findById(phaseId);
      if (!existing) throw new NotFoundError("Phase");
      const project = await projectAccess(repositories, context, existing.projectId);
      const phases = await repositories.phases.list(existing.projectId);
      if (input.number !== undefined && phases.some((phase) => phase.id !== phaseId && phase.number === input.number)) throw new ConflictError(`Phase number ${input.number} is already in use`);
      if (existing.isActive && input.isActive === false) throw new ValidationError("A project must have an active phase");
      if (input.isActive && !existing.isActive) {
        assertCanStartPhase(context, project);
        if (afterPhaseId) {
          if (phases.find((phase) => phase.isActive)?.id !== afterPhaseId) throw new ConflictError("Another phase was already started");
          if ((await repositories.tasks.countByPhase(afterPhaseId)) === 0) throw new ConflictError("The current phase has no tasks");
          if (await repositories.tasks.hasIncompleteByPhase(afterPhaseId)) throw new ConflictError("The current phase has unfinished work again");
        }
        await repositories.phases.deactivateOthers(existing.projectId, phaseId);
      }
      return repositories.phases.update(phaseId, input);
    });
  }
  async delete(context: RequestContext, phaseId: string, options: { taskAction?: "move" | "delete"; targetPhaseId?: string } = {}) {
    return this.unitOfWork.run(async (repositories) => {
      const existing = await repositories.phases.findById(phaseId);
      if (!existing) throw new NotFoundError("Phase");
      const project = await projectAccess(repositories, context, existing.projectId);
      // Deleting the active phase starts another one in its place.
      if (existing.isActive) assertCanStartPhase(context, project);
      const taskCount = await repositories.tasks.countByPhase(phaseId);
      if (taskCount > 0) {
        if (!options.taskAction) throw new ValidationError("Choose whether to move or delete this phase's tasks");
        if (options.taskAction === "move") {
          if (!options.targetPhaseId) throw new ValidationError("Choose a phase to move tasks into");
          const target = await repositories.phases.findById(options.targetPhaseId);
          if (!target || target.projectId !== existing.projectId || target.id === phaseId) throw new ValidationError("Tasks can only be moved to another phase in this project");
          await repositories.tasks.reassignPhase(phaseId, target.id);
        } else {
          await repositories.tasks.deleteByPhase(phaseId);
        }
      }
      const phases = await repositories.phases.list(existing.projectId);
      const replacement = existing.isActive ? phases.filter((phase) => phase.id !== phaseId).sort((a, b) => b.number - a.number)[0] : undefined;
      if (replacement) {
        await repositories.phases.deactivateOthers(existing.projectId);
        await repositories.phases.update(replacement.id, { isActive: true });
      }
      await repositories.phases.delete(phaseId);
    });
  }
  async ensureBranch(context: ProjectContext, phaseId: string) { return this.unitOfWork.run(async (repositories) => { const phase = await repositories.phases.findById(phaseId); if (!phase || phase.projectId !== context.projectId) throw new NotFoundError("Phase"); const project = await projectAccess(repositories, context, context.projectId); if (project.mergeTarget !== "phase") throw new ValidationError("Phase branches are disabled for this project"); const branchName = phase.branchName ?? phaseBranchName(project.key, phase.number); if (!phase.branchName) await repositories.phases.update(phase.id, { branchName }); return { phaseId: phase.id, branchName }; }); }
  async mergeToMain(context: ProjectContext, phaseId: string) { return this.unitOfWork.run(async (repositories) => { const phase = await repositories.phases.findById(phaseId); if (!phase || phase.projectId !== context.projectId) throw new NotFoundError("Phase"); const project = await projectAccess(repositories, context, context.projectId); if (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId) throw new ForbiddenError("Only the project owner or an administrator can merge a phase to main"); await assertWorkAllowed(repositories, context.projectId); if (project.mergeTarget !== "phase") throw new ValidationError("Phase-to-main merge is only available in phase mode"); if (await repositories.tasks.hasIncompleteByPhase(phaseId)) throw new ValidationError("Every task in the phase must be DONE or CANCELLED before merging to main"); const branchName = phase.branchName ?? phaseBranchName(project.key, phase.number); if (!phase.branchName) await repositories.phases.update(phase.id, { branchName }); return { phaseId: phase.id, branchName, target: "main" as const }; }); }
}

export class UserApplicationService implements UserService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now: () => string = () => new Date().toISOString(), private readonly newId: () => string = randomUUID, private readonly tokenAdapter: { create: () => { token: string; prefix: string }; hash: (token: string) => string; encrypt: (token: string) => string; decrypt: (ciphertext: string) => string } = { create: () => { throw new Error("Token issuer is not configured"); }, hash: () => { throw new Error("Token issuer is not configured"); }, encrypt: () => { throw new Error("Token encryption is not configured"); }, decrypt: () => { throw new Error("Token encryption is not configured"); } }, private readonly webhookSecretAdapter: { create: () => string; encrypt: (secret: string) => string } = { create: () => { throw new Error("Webhook secret issuer is not configured"); }, encrypt: () => { throw new Error("Webhook secret issuer is not configured"); } }) {}
  async list(context: RequestContext) { if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); return this.unitOfWork.run((repositories) => repositories.users.list()); }
  async updateProfile(context: RequestContext, input: { name: string; email: string }) { if (context.actor.kind !== "HUMAN") throw new ValidationError("Agent profiles are managed by administrators"); return this.unitOfWork.run((repositories) => repositories.users.saveProfile(context.actor.userId, input)); }
  async updateAvatar(context: RequestContext, userId: string, avatarUrl: string | null) { if (context.actor.userId !== userId && context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); if (avatarUrl !== null) { const match = avatarUrl.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=]+)$/i); if (!match || Buffer.byteLength(match[2]!, "base64") > 2 * 1024 * 1024) throw new ValidationError("Profile pictures must be valid images smaller than 2 MB"); } return this.unitOfWork.run(async (repositories) => { if (!(await repositories.users.findById(userId))) throw new NotFoundError("User"); return repositories.users.updateAvatar(userId, avatarUrl); }); }
  async updateAgentCapabilities(context: RequestContext, agentId: string, profile: AgentCapabilityProfile) { if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); return this.unitOfWork.run(async (repositories) => { const agent = await repositories.users.findById(agentId); if (!agent) throw new NotFoundError("Agent"); if (agent.kind !== "AGENT") throw new ValidationError("Capability profiles can only be assigned to agent identities"); return repositories.users.updateCapabilityProfile(agentId, profile); }); }
  async createAgent(context: RequestContext, input: { name: string; email?: string }) { if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); const id = this.newId(); return this.unitOfWork.run((repositories) => repositories.users.createAgent({ id, name: input.name, email: input.email ?? `${id.slice(0, 8)}@agents.taskforge.local`, createdAt: this.now() })); }
  async createIntegration(context: RequestContext, input: { name: string }) { if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); const id = this.newId(); return this.unitOfWork.run((repositories) => repositories.users.createIntegration({ id, name: input.name, email: `${id.slice(0, 8)}@integrations.taskforge.local`, createdAt: this.now() })); }
  async updateAgentWebhook(context: RequestContext, agentId: string, webhookUrl: string | null) { if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); return this.unitOfWork.run(async (repositories) => { const agent = await repositories.users.findById(agentId); if (!agent) throw new NotFoundError("Agent"); if (agent.kind !== "AGENT") throw new ValidationError("Only agent identities can have a webhook URL"); const configuration = await repositories.users.getWebhookConfiguration(agentId); if (webhookUrl && !configuration?.secretCiphertext) { const webhookSecret = this.webhookSecretAdapter.create(); const user = await repositories.users.updateWebhookConfiguration(agentId, { webhookUrl, secretCiphertext: this.webhookSecretAdapter.encrypt(webhookSecret), secretVersion: 1 }); return { user, webhookSecret }; } return { user: await repositories.users.updateWebhookConfiguration(agentId, { webhookUrl }) }; }); }
  async rotateAgentWebhookSecret(context: RequestContext, agentId: string) { if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); return this.unitOfWork.run(async (repositories) => { const agent = await repositories.users.findById(agentId); if (!agent) throw new NotFoundError("Agent"); if (agent.kind !== "AGENT") throw new ValidationError("Only agent identities can have a webhook signing secret"); const configuration = await repositories.users.getWebhookConfiguration(agentId); const webhookSecret = this.webhookSecretAdapter.create(); const user = await repositories.users.updateWebhookConfiguration(agentId, { secretCiphertext: this.webhookSecretAdapter.encrypt(webhookSecret), secretVersion: (configuration?.secretVersion ?? 0) + 1 }); return { user, webhookSecret }; }); }
  async deleteAgent(context: RequestContext, agentId: string) { if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); return this.unitOfWork.run(async (repositories) => { const agent = await repositories.users.findById(agentId); if (!agent) throw new NotFoundError("Agent"); if (agent.kind === "HUMAN") throw new ValidationError("Only agent and integration identities can be deleted"); if (await repositories.users.hasAgentHistory(agentId)) throw new ConflictError("This agent has project or task history and cannot be deleted. Revoke its tokens and remove its project memberships instead."); await repositories.users.deleteAgent(agentId); }); }
  private canManage(context: RequestContext, userId: string) { if (context.actor.userId !== userId && context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required"); }
  async listTokens(context: RequestContext, userId: string) { this.canManage(context, userId); return this.unitOfWork.run(async (repositories) => { if (!(await repositories.users.findById(userId))) throw new NotFoundError("User"); return repositories.tokens.listForUser(userId); }); }
  async issueToken(context: RequestContext, userId: string, input: { name: string; expiresInDays: number | null; permissions?: string[] | null }) { this.canManage(context, userId); return this.unitOfWork.run(async (repositories) => { const owner = await repositories.users.findById(userId); if (!owner) throw new NotFoundError("User"); const permissions = owner.kind === "INTEGRATION" ? ["task:read"] : input.permissions ?? null; const { token, prefix } = this.tokenAdapter.create(); const now = new Date(this.now()); const expiresAt = input.expiresInDays === null ? null : new Date(now.getTime() + input.expiresInDays * 86_400_000).toISOString(); await repositories.tokens.create({ id: this.newId(), userId, name: input.name, prefix, hash: this.tokenAdapter.hash(token), ciphertext: this.tokenAdapter.encrypt(token), permissions, expiresAt, createdAt: now.toISOString() }); return { token, prefix, expiresAt }; }); }
  async revealToken(context: RequestContext, userId: string, tokenId: string) { this.canManage(context, userId); return this.unitOfWork.run(async (repositories) => { const token = await repositories.tokens.findById(tokenId); if (!token || token.userId !== userId) throw new NotFoundError("Token"); if (token.revokedAt) throw new ValidationError("Revoked tokens cannot be revealed"); if (!token.ciphertext) throw new ValidationError("This token was issued before reveal support and cannot be recovered. Revoke it and issue a new one."); try { return { token: this.tokenAdapter.decrypt(token.ciphertext) }; } catch { throw new ValidationError("Could not decrypt this token. Check TOKEN_ENCRYPTION_KEY."); } }); }
  async revokeToken(context: RequestContext, tokenId: string) { return this.unitOfWork.run(async (repositories) => { const token = await repositories.tokens.findById(tokenId); if (!token) throw new NotFoundError("Token"); this.canManage(context, token.userId); await repositories.tokens.revoke(tokenId); }); }
  async agentOperations(context: RequestContext) {
    if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access required");
    return this.unitOfWork.run(async (repositories) => {
      const agents = (await repositories.users.list()).filter((user) => user.kind === "AGENT");
      const agentIds = agents.map((agent) => agent.id);
      const [tasks, activity, activeAssignmentCounts] = await Promise.all([
        repositories.reporting.listAgentInProgressTasks(agentIds),
        repositories.reporting.listAgentLastActive(agentIds),
        repositories.tasks.activeAssignmentCounts(agentIds),
      ]);
      const tasksByAgent = new Map<string, typeof tasks>();
      for (const task of tasks) {
        if (!task.assigneeId) continue;
        tasksByAgent.set(task.assigneeId, [...(tasksByAgent.get(task.assigneeId) ?? []), task]);
      }
      const lastActiveByAgent = new Map(activity.map((entry) => [entry.agentId, entry.lastActiveAt]));
      const cutoff = new Date(new Date(this.now()).getTime() - STUCK_THRESHOLD_MS).toISOString();
      return agents.map((agent) => {
        const inProgressTasks = tasksByAgent.get(agent.id) ?? [];
        return {
          id: agent.id,
          name: agent.name,
          email: agent.email,
          kind: agent.kind,
          role: agent.role,
          avatarUrl: agent.avatarUrl,
          webhookUrl: agent.webhookUrl ?? null,
          capabilityProfile: agent.capabilityProfile ?? null,
          capabilityProfileError: agent.capabilityProfileError ?? null,
          createdAt: agent.createdAt,
          lastActiveAt: lastActiveByAgent.get(agent.id) ?? null,
          openTaskCount: activeAssignmentCounts.get(agent.id) ?? 0,
          stuckTaskCount: inProgressTasks.filter((task) => task.updatedAt < cutoff).length,
          inProgressTasks: inProgressTasks.map((task) => ({ id: task.id, title: task.title, number: task.number, projectId: task.projectId, projectName: task.projectName, projectKey: task.projectKey, updatedAt: task.updatedAt, isStuck: task.updatedAt < cutoff })),
        };
      });
    });
  }
}
