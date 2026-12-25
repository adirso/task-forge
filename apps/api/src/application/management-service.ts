import { randomUUID } from "node:crypto";
import type { AgentWorkflow, ManagementAgent, ManagementSnapshot, ManagementStep, ProjectManagementPolicy, TaskManagementAction } from "@taskforge/contracts";
import { assertAgentBudgetAllows } from "./agent-usage-service.js";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.js";
import { assertTokenScope, type ProjectContext, type RequestContext } from "./context.js";
import { agentUnavailableReason, decideFixEscalation, recordFixEscalation } from "./fix-escalation.js";
import type { ProjectEntity, TaskDispatchEntity, TaskEntity } from "./models.js";
import type { ManagedTaskEntity, RepositorySet, UnitOfWork } from "./repositories.js";
import { createFixRun } from "./run-service.js";
import { enqueueTaskAssignedWebhook } from "./transition-effects.js";

type ManagedProject = ProjectEntity & { managementPolicy: ProjectManagementPolicy; agentWorkflow: AgentWorkflow };

function requireManaged(project: ProjectEntity): ManagedProject {
  if (!project.managementPolicy || !project.agentWorkflow || project.archivedAt) throw new ConflictError("This project is not managed by One Above All");
  return project as ManagedProject;
}

const hasOpenRun = ({ runs }: ManagedTaskEntity) => runs.some((run) => run.status === "PENDING" || run.status === "RUNNING");

/** Whether a task uses one of the project's active-task places. Work a person took over and tasks awaiting merge do not. */
function isActive(project: ManagedProject, { task }: ManagedTaskEntity) {
  const { approved, ...working } = project.agentWorkflow;
  if (task.status === "BACKLOG" || task.status === approved || !Object.values(working).includes(task.status) || task.assignee?.kind === "HUMAN") return false;
  return task.status !== working.implementationQueue || Boolean(task.assigneeId);
}

/** The hand-over a task is waiting for, or null when it should be left alone. */
function nextStep(project: ManagedProject, item: ManagedTaskEntity, canWork: (agentId: string) => boolean): ManagementStep | null {
  const { task, runs } = item;
  const { managementPolicy: policy, agentWorkflow: workflow } = project;
  if (hasOpenRun(item)) return null;
  // Only unassigned work is picked up: an assignee here was chosen by someone.
  if (task.status === workflow.implementationQueue || task.status === "BACKLOG") return task.assigneeId ? null : { role: "IMPLEMENTER", kind: "IMPLEMENTATION", agentId: policy.implementerAgentId };

  // Later steps take over from an agent that worked on the task. Anyone else was given it on purpose.
  const known = [policy.implementerAgentId, policy.reviewerAgentId, project.escalationPolicy?.agentId, ...runs.map((run) => run.executedById)];
  if (task.assigneeId && (task.assignee?.kind !== "AGENT" || !known.includes(task.assigneeId))) return null;
  const previous = (...kinds: string[]) => runs.find((run) => run.executedById && kinds.includes(run.kind))?.executedById ?? null;
  if (task.status === workflow.reviewHandoff) return { role: "REVIEWER", kind: "REVIEW", agentId: policy.reviewerAgentId };
  if (task.status === workflow.fixNeeded) {
    const implementer = previous("IMPLEMENTATION");
    return { role: "IMPLEMENTER", kind: "FIX", agentId: implementer && canWork(implementer) ? implementer : policy.implementerAgentId };
  }
  if (task.status === workflow.reReview) {
    const reviewer = previous("REVIEW", "RE_REVIEW");
    const allowed = project.reviewPolicy.allowedReviewerAgentIds;
    // An agent that also changed the code cannot approve it.
    const eligible = reviewer && canWork(reviewer) && (!allowed.length || allowed.includes(reviewer)) && !runs.some((run) => run.executedById === reviewer && ["IMPLEMENTATION", "FIX"].includes(run.kind));
    return { role: "REVIEWER", kind: "RE_REVIEW", agentId: eligible ? reviewer : policy.reviewerAgentId };
  }
  return null;
}

/** The narrow API the One Above All service uses. TaskForge resolves every step itself, so a stale or repeated request cannot misroute work. */
export class ManagementApplicationService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now: () => string = () => new Date().toISOString(), private readonly newId: () => string = randomUUID) {}

  async snapshot(context: ProjectContext): Promise<ManagementSnapshot> {
    return this.unitOfWork.run(async (r) => {
      const project = requireManaged(await this.access(r, context, context.projectId));
      const policy = project.managementPolicy;
      if (context.actor.userId === policy.managerAgentId) await r.management.recordSeen(project.id, this.now());
      const phase = await r.phases.findActive(project.id);
      const items = phase ? await r.management.listUnfinished(phase.id) : [];
      const agents = await this.agents(r, project, items);
      const canWork = (id: string) => agents.get(id)?.unavailableReason === null;
      return {
        serverTime: this.now(),
        project: { id: project.id, key: project.key, name: project.name },
        policy,
        workflow: project.agentWorkflow,
        activePhase: phase ? { id: phase.id, number: phase.number } : null,
        agents: [...agents.values()],
        tasks: items.map((item) => {
          const { task, runs, runLimit, dispatch } = item;
          const latest = runs[0];
          return {
            id: task.id, number: task.number, title: task.title, status: task.status, priority: task.priority, position: task.position,
            assigneeId: task.assigneeId, assigneeKind: task.assignee?.kind ?? null, active: isActive(project, item), blockedBy: blockers(task), runCount: runs.length, runLimit,
            next: nextStep(project, item, canWork),
            dispatch: dispatch ? { role: dispatch.role, agentId: dispatch.agentId, dispatchedAt: dispatch.dispatchedAt } : null,
            latestRun: latest ? { id: latest.id, kind: latest.kind, status: latest.status, controlState: latest.controlState, agentId: latest.executedById ?? latest.assignedAgentId, attemptCount: latest.attemptCount, maxAttempts: latest.maxAttempts, createdAt: latest.createdAt, updatedAt: latest.updatedAt, completedAt: latest.completedAt } : null,
          };
        }),
      };
    });
  }

  async act(context: RequestContext, taskId: string, input: TaskManagementAction) {
    return this.unitOfWork.run(async (r) => {
      assertTokenScope(context, "task:orchestrate");
      await r.management.lockTask(taskId);
      const existing = await r.tasks.findById(taskId);
      if (!existing) throw new NotFoundError("Task");
      const project = requireManaged(await this.access(r, context, existing.projectId));
      if (context.actor.userId !== project.managementPolicy.managerAgentId) throw new ForbiddenError("Only this project's One Above All manager can do this");
      const phase = await r.phases.findActive(project.id);
      if (!phase || existing.phaseId !== phase.id) throw new ConflictError("This task is not in the active phase");
      if (existing.status !== input.expectedStatus || existing.assigneeId !== input.expectedAssigneeId) throw new ConflictError("This task changed; refresh it before acting on it");
      const items = await r.management.listUnfinished(phase.id);
      const item = items.find((candidate) => candidate.task.id === taskId);
      if (!item) throw new ConflictError("This task is already finished");
      return this.dispatch(r, context, project, items, item);
    });
  }

  private async dispatch(r: RepositorySet, context: RequestContext, project: ManagedProject, items: ManagedTaskEntity[], item: ManagedTaskEntity) {
    const { task: existing } = item;
    if (item.dispatch) throw new ConflictError("This step was already handed over");
    const agents = await this.agents(r, project, items);
    const step = nextStep(project, item, (id) => agents.get(id)?.unavailableReason === null);
    if (!step) throw new ConflictError(hasOpenRun(item) ? "This task still has an open agent run" : "This task is not waiting for a hand-over");
    const agent = agents.get(step.agentId);
    if (!agent || agent.unavailableReason) throw new ConflictError(`${agent?.name ?? "The agent"} cannot take this task because ${agent?.unavailableReason ?? "it was removed"}`);
    if (agent.maxConcurrency !== null && agent.busyTasks >= agent.maxConcurrency) throw new ConflictError(`${agent.name} is at capacity`);
    if (item.runs.length >= item.runLimit) throw new ConflictError(`This task has used all ${item.runLimit} of its agent runs`);
    if (step.kind === "IMPLEMENTATION") {
      const waitingFor = blockers(existing);
      if (waitingFor.length) throw new ConflictError(`Task is blocked by incomplete dependencies: ${waitingFor.join(", ")}`);
      const { maxActiveTasks } = project.managementPolicy;
      if (items.filter((other) => isActive(project, other)).length >= maxActiveTasks) throw new ConflictError(`This project already has ${maxActiveTasks} active task${maxActiveTasks === 1 ? "" : "s"}`);
    }
    await assertAgentBudgetAllows(r, existing);

    const now = this.now();
    const status = step.kind === "IMPLEMENTATION" ? project.agentWorkflow.implementationQueue : existing.status;
    const task = await r.tasks.update(existing.id, { status, assigneeId: step.agentId });
    const run = step.kind === "FIX" ? await this.escalateModel(r, context, project, task, now) : null;
    const dispatch: TaskDispatchEntity = { taskId: task.id, status, role: step.role, agentId: step.agentId, dispatchedAt: now };
    await r.management.saveDispatch(dispatch);
    await r.activity.record({ projectId: project.id, taskId: task.id, actorId: context.actor.userId, action: "task.managed_dispatch", metadata: { role: step.role, kind: step.kind, agentId: step.agentId, previousAssigneeId: existing.assigneeId, previousStatus: existing.status, status } });
    await enqueueTaskAssignedWebhook(r, task, context, this.newId, this.now, run);
    return { taskId: task.id, status, step, dispatchedAt: now };
  }

  /** A model-only escalation changes how the implementer runs, so it is decided here, once the implementer has the fix. */
  private async escalateModel(r: RepositorySet, context: RequestContext, project: ManagedProject, task: TaskEntity, now: string) {
    if (!project.escalationPolicy || project.escalationPolicy.agentId) return null;
    const escalation = await decideFixEscalation(r, project, task, await r.tasks.countStatusEntries(task.id, task.status));
    if (escalation?.outcome !== "ESCALATED") return null;
    const run = await createFixRun(r, context, task, escalation, now, this.newId);
    await recordFixEscalation(r, context, task, escalation, run.id, now, this.newId);
    return run;
  }

  /** The configured agents plus everyone who ran one of these tasks. */
  private async agents(r: RepositorySet, project: ManagedProject, items: ManagedTaskEntity[]) {
    const { implementerAgentId, reviewerAgentId } = project.managementPolicy;
    const ids = [...new Set([implementerAgentId, reviewerAgentId, ...items.flatMap((item) => item.runs.map((run) => run.executedById))].filter((id): id is string => Boolean(id)))];
    const busy = await r.management.busyTaskCounts(ids);
    const agents = new Map<string, ManagementAgent>();
    for (const id of ids) {
      const user = await r.users.findById(id);
      if (user?.kind === "AGENT") agents.set(id, { id, name: user.name, unavailableReason: await agentUnavailableReason(r, project, id), busyTasks: busy.get(id) ?? 0, maxConcurrency: user.capabilityProfile?.maxConcurrency ?? null });
    }
    return agents;
  }

  private async access(r: RepositorySet, context: RequestContext, projectId: string) {
    const project = await r.projects.findById(projectId);
    if (!project) throw new NotFoundError("Project");
    if (context.actor.role !== "ADMIN" && !(await r.memberships.isMember(projectId, context.actor.userId))) throw new ForbiddenError("You are not a member of this project");
    return project;
  }
}

function blockers(task: TaskEntity) {
  return (task.dependencies ?? []).filter((dependency) => dependency.isBlocking).map((dependency) => `${dependency.projectKey}-${dependency.number}`);
}
