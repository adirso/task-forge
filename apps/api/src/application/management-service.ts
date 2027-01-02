import { chooseReviewer, providerFallback, providerHold, providerPolicyEnabled } from "./review-provider.js";
import { randomUUID } from "node:crypto";
import type { AgentWorkflow, ManagementAgent, ManagementHold, ManagementSnapshot, ManagementStatus, ManagementStep, ProjectManagementPolicy, RunLimitDecision, RunLimitRequest, TaskManagementAction } from "@taskforge/contracts";
import { assertAgentBudgetAllows } from "./agent-usage-service.js";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.js";
import { assertTokenScope, type ProjectContext, type RequestContext } from "./context.js";
import { agentUnavailableReason, decideFixEscalation, postTaskNote, recordFixEscalation } from "./fix-escalation.js";
import type { ProjectEntity, TaskDispatchEntity, TaskEntity, TaskHoldEntity } from "./models.js";
import type { ManagedTaskEntity, RepositorySet, UnitOfWork } from "./repositories.js";
import { AgentRunApplicationService, createFixRun, createQueuedRun, redact } from "./run-service.js";
import { enqueueTaskAssignedWebhook } from "./transition-effects.js";

/** The service checks in at least every 30 seconds. */
const CONNECTED_MS = 60_000;

type ManagedProject = ProjectEntity & { managementPolicy: ProjectManagementPolicy; agentWorkflow: AgentWorkflow };

function requireManaged(project: ProjectEntity): ManagedProject {
  if (!project.managementPolicy || !project.agentWorkflow || project.archivedAt) throw new ConflictError("This project is not managed by One Above All");
  return project as ManagedProject;
}


const toHold = ({ id, kind, reason, heldAt, stoppedAt, request }: TaskHoldEntity): ManagementHold => ({ id, kind, reason, heldAt, stoppedAt, request });
const isOpen = (hold: TaskHoldEntity | null) => Boolean(hold && !hold.releasedAt);
/** Whether the task waits for a person. Waiting for an agent ends by itself, so it does not count. */
const isHeld = ({ hold }: ManagedTaskEntity) => isOpen(hold) && hold?.kind !== "AGENT_WAIT";
/** Whether the task's current step may run again, because a person let it continue. */
const isResumed = (item: ManagedTaskEntity) => Boolean(item.hold && !isHeld(item));
/** A run nobody claimed before the task got stuck. Handing the task over again offers the same run. */
const unclaimedRun = (item: ManagedTaskEntity) => (item.hold?.releasedAt && item.runs[0]?.status === "PENDING" && item.runs[0].controlState === "ACTIVE" && !item.runs[0].retryAt ? item.runs[0] : null);
const hasOpenRun = (item: ManagedTaskEntity) => item.runs.some((run) => run.status === "RUNNING" || (run.status === "PENDING" && run !== unclaimedRun(item)));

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
  if (hasOpenRun(item) || isHeld(item)) return null;
  const queued = task.status === workflow.implementationQueue || task.status === "BACKLOG";
  if (queued && !task.assigneeId) return { role: "IMPLEMENTER", kind: "IMPLEMENTATION", agentId: policy.implementerAgentId };
  // Only unassigned work is picked up: an assignee here was chosen by someone.
  if (queued && !isResumed(item)) return null;

  // Later steps take over from an agent that worked on the task. Anyone else was given it on purpose.
  const known = [policy.implementerAgentId, policy.reviewerAgentId, project.escalationPolicy?.agentId, ...runs.map((run) => run.executedById)];
  if (task.assigneeId && (task.assignee?.kind !== "AGENT" || !known.includes(task.assigneeId))) return null;
  // Once a person lets a stuck task continue, its last step runs again even if the status shows work in progress.
  const unclaimed = unclaimedRun(item);
  const resumed = isResumed(item) && [workflow.implementationStart, workflow.reviewStart, workflow.fixStart].includes(task.status) ? runs[0]?.kind : undefined;
  const kind = unclaimed ? unclaimed.kind : queued ? "IMPLEMENTATION" : task.status === workflow.reviewHandoff ? "REVIEW" : task.status === workflow.fixNeeded ? "FIX" : task.status === workflow.reReview ? "RE_REVIEW" : resumed;
  const previous = (...kinds: string[]) => runs.find((run) => run.executedById && kinds.includes(run.kind))?.executedById ?? null;
  if (unclaimed?.assignedAgentId) return { role: unclaimed.kind === "REVIEW" || unclaimed.kind === "RE_REVIEW" ? "REVIEWER" : "IMPLEMENTER", kind: unclaimed.kind, agentId: unclaimed.assignedAgentId };
  if (kind === "REVIEW") return { role: "REVIEWER", kind, agentId: policy.reviewerAgentId };
  if (kind === "FIX" || kind === "IMPLEMENTATION") {
    const implementer = previous("IMPLEMENTATION");
    return { role: "IMPLEMENTER", kind, agentId: implementer && canWork(implementer) ? implementer : policy.implementerAgentId };
  }
  if (kind === "RE_REVIEW") {
    const reviewer = previous("REVIEW", "RE_REVIEW");
    const allowed = project.reviewPolicy.allowedReviewerAgentIds;
    // An agent that also changed the code cannot approve it.
    const eligible = reviewer && canWork(reviewer) && (!allowed.length || allowed.includes(reviewer)) && !runs.some((run) => run.executedById === reviewer && ["IMPLEMENTATION", "FIX"].includes(run.kind));
    return { role: "REVIEWER", kind, agentId: eligible ? reviewer : policy.reviewerAgentId };
  }
  return null;
}

/** The narrow API the One Above All service uses. TaskForge resolves every step itself, so a stale or repeated request cannot misroute work. */
export class ManagementApplicationService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now: () => string = () => new Date().toISOString(), private readonly newId: () => string = randomUUID) { this.runs = new AgentRunApplicationService(unitOfWork, now, newId as typeof randomUUID); }
  private readonly runs: AgentRunApplicationService;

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
        tasks: await Promise.all(items.map(async (item) => {
          const { task, runs, runLimit, dispatch } = item;
          const latest = runs[0];
          return {
            ...(policy.preferDisjointFiles && {
              fileConflict: Boolean(task.fileWarnings?.length),
              expectedFiles: task.pullRequestState === "MERGED" ? [] : task.expectedFiles,
            }),
            id: task.id, number: task.number, title: task.title, status: task.status, priority: task.priority, position: task.position,
            assigneeId: task.assigneeId, assigneeKind: task.assignee?.kind ?? null, active: isActive(project, item), blockedBy: blockers(task), runCount: runs.length, runLimit,
            next: (await this.routeReview(r, project, item, agents, nextStep(project, item, canWork))).step,
            dispatch: dispatch ? { role: dispatch.role, agentId: dispatch.agentId, dispatchedAt: dispatch.dispatchedAt } : null,
            hold: item.hold && isOpen(item.hold) ? toHold(item.hold) : null,
            latestRun: latest ? { id: latest.id, kind: latest.kind, status: latest.status, controlState: latest.controlState, agentId: latest.executedById ?? latest.assignedAgentId, attemptCount: latest.attemptCount, maxAttempts: latest.maxAttempts, createdAt: latest.createdAt, updatedAt: latest.updatedAt, completedAt: latest.completedAt, retryAt: latest.retryAt ?? null } : null,
          };
        })),
      };
    });
  }

  /** What people see about the service. Unlike the snapshot, reading it does not count as contact from the manager. */
  async status(context: ProjectContext): Promise<ManagementStatus> {
    return this.unitOfWork.run(async (r) => {
      const project = requireManaged(await this.access(r, context, context.projectId));
      const serverTime = this.now();
      const lastSeenAt = await r.management.findSeen(project.id);
      const phase = await r.phases.findActive(project.id);
      const holds = phase ? await r.management.listOpenHolds(phase.id) : [];
      const connected = lastSeenAt !== null && Date.parse(serverTime) - Date.parse(lastSeenAt) <= CONNECTED_MS;
      return {
        serverTime, lastSeenAt,
        state: !connected ? "NOT_CONNECTED" : holds.some((hold) => !hold.stoppedAt) ? "NEEDS_ATTENTION" : "RUNNING",
        activePhase: phase ? { id: phase.id, number: phase.number } : null,
        holds: holds.map((hold) => ({ taskId: hold.taskId, hold: toHold(hold) })),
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
      if (input.action === "HOLD") return this.hold(r, context, item, { kind: input.waitForAgent ? "AGENT_WAIT" : "STUCK", reason: input.reason, request: null });
      if (input.action === "REQUEST_RUNS") return this.requestRuns(r, context, project, items, item);
      if (isHeld(item)) throw new ConflictError("This task is on hold until a person lets it continue");
      if (input.action === "RETRY") return this.retry(r, context, project, item, input.runId);
      return this.dispatch(r, context, project, items, item);
    });
  }

  /** A person hands a stuck task back to the manager. */
  async release(context: RequestContext, taskId: string) {
    return this.unitOfWork.run(async (r) => {
      await r.management.lockTask(taskId);
      const task = await r.tasks.findById(taskId);
      if (!task) throw new NotFoundError("Task");
      const project = await this.access(r, context, task.projectId);
      if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && context.actor.userId !== project.ownerId)) throw new ForbiddenError("Only the project owner or an administrator can let One Above All continue");
      const hold = await r.management.findHold(taskId);
      if (!hold || hold.releasedAt) return { released: false };
      await r.management.releaseHold(taskId, this.now());
      await r.activity.record({ projectId: project.id, taskId, actorId: context.actor.userId, action: "task.management_hold_released", metadata: { holdId: hold.id } });
      return { released: true };
    });
  }

  /** The owner allows more runs or stops the task. Agents can only ask. */
  async decideRunLimit(context: RequestContext, taskId: string, input: RunLimitDecision) {
    return this.unitOfWork.run(async (r) => {
      await r.management.lockTask(taskId);
      const task = await r.tasks.findById(taskId);
      if (!task) throw new NotFoundError("Task");
      const project = await this.access(r, context, task.projectId);
      if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && context.actor.userId !== project.ownerId)) throw new ForbiddenError("Only the project owner or an administrator can answer this request");
      const requestId = `management:${input.holdId}`;
      const granted = await r.runs.findCycleGrant(requestId);
      if (granted?.taskId === taskId && input.approve) return { approved: true, runLimit: (await r.runs.cycleState(taskId)).limit };
      const hold = await r.management.findHold(taskId);
      if (!hold || hold.id !== input.holdId || hold.kind !== "RUN_LIMIT" || hold.releasedAt) throw new ConflictError("This request is no longer open");
      const now = this.now();
      const cycle = await r.runs.cycleState(taskId);
      if (!input.approve) {
        if (!hold.stoppedAt) {
          await r.management.stopHold(taskId, now);
          await r.activity.record({ projectId: project.id, taskId, actorId: context.actor.userId, action: "task.agent_runs_declined", metadata: { holdId: hold.id, runLimit: cycle.limit } });
        }
        return { approved: false, runLimit: cycle.limit };
      }
      const newLimit = cycle.limit + input.additionalRuns;
      const { created } = await r.runs.grantCycle({ taskId, priorCount: cycle.count, newLimit, additionalRuns: input.additionalRuns, requestId, smithyEventId: requestId, actorId: context.actor.userId, createdAt: now });
      if (!created) throw new ConflictError("More runs were already allowed for this step");
      await r.management.releaseHold(taskId, now);
      await r.activity.record({ projectId: project.id, taskId, actorId: context.actor.userId, action: "task.agent_runs_granted", metadata: { holdId: hold.id, additionalRuns: input.additionalRuns, priorCount: cycle.count, newLimit } });
      return { approved: true, runLimit: newLimit };
    });
  }

  private async requestRuns(r: RepositorySet, context: RequestContext, project: ManagedProject, items: ManagedTaskEntity[], item: ManagedTaskEntity) {
    if (item.hold && isHeld(item)) return { taskId: item.task.id, hold: toHold(item.hold) };
    const agents = await this.agents(r, project, items);
    const step = nextStep(project, item, (id) => agents.get(id)?.unavailableReason === null);
    if (!step || item.dispatch) throw new ConflictError("This task is not waiting for a hand-over");
    if (item.runs.length < item.runLimit) throw new ConflictError("This task still has agent runs left");
    const findings = (await r.findings.listForTask(item.task.id)).filter((finding) => finding.disposition === "OPEN" || finding.disposition === "FIX_NEEDED").slice(-5).map((finding) => redact(`${finding.severity}: ${finding.title}`));
    const fixRounds = item.runs.filter((run) => run.kind === "FIX").length;
    const request: RunLimitRequest = { runCount: item.runs.length, runLimit: item.runLimit, fixRounds, nextKind: step.kind, findings };
    const reason = `It has used all ${item.runLimit} of its agent runs, including ${fixRounds} fix ${fixRounds === 1 ? "round" : "rounds"}. The next step is ${{ IMPLEMENTATION: "implementation", REVIEW: "review", FIX: "a fix", RE_REVIEW: "re-review" }[step.kind]}.`;
    return this.hold(r, context, item, { kind: "RUN_LIMIT", reason, request });
  }

  private async hold(r: RepositorySet, context: RequestContext, item: ManagedTaskEntity, input: Pick<TaskHoldEntity, "kind" | "reason" | "request">) {
    const { task } = item;
    // Asking again changes nothing, so a restarted service cannot post twice.
    if (item.hold && (isHeld(item) || (isOpen(item.hold) && input.kind === "AGENT_WAIT"))) return { taskId: task.id, hold: toHold(item.hold) };
    if (task.assignee?.kind === "HUMAN") throw new ConflictError("This task belongs to a person");
    const now = this.now();
    const hold: TaskHoldEntity = { ...input, taskId: task.id, id: this.newId(), reason: redact(input.reason), heldAt: now, stoppedAt: null, releasedAt: null };
    await r.management.saveHold(hold);
    await postTaskNote(r, context, task.id, `${hold.kind === "AGENT_WAIT" ? "One Above All is waiting to continue this task." : "One Above All stopped working on this task."} ${hold.reason}`, now, this.newId);
    await r.activity.record({ projectId: task.projectId, taskId: task.id, actorId: context.actor.userId, action: "task.management_held", metadata: { holdId: hold.id, kind: hold.kind, reason: hold.reason } });
    return { taskId: task.id, hold: toHold(hold) };
  }

  private async retry(r: RepositorySet, context: RequestContext, project: ManagedProject, item: ManagedTaskEntity, runId: string) {
    const run = item.runs[0];
    if (!run || run.id !== runId || run.controlState !== "ACTIVE") throw new ConflictError("This is no longer the task's latest run");
    if (run.status !== "FAILED" || run.attemptCount >= run.maxAttempts) throw new ConflictError("This run cannot be retried");
    const agentId = run.assignedAgentId ?? run.executedById;
    if (!agentId || item.task.assigneeId !== agentId) throw new ConflictError("This task was given to someone else");
    const agent = (await this.agents(r, project, [item])).get(agentId);
    if (!agent || agent.unavailableReason) throw new ConflictError(`${agent?.name ?? "The agent"} cannot take this task because ${agent?.unavailableReason ?? "it was removed"}`);
    await assertAgentBudgetAllows(r, item.task);
    await this.runs.retry(r, context, project, run);
    await r.management.clearHold(item.task.id);
    return { taskId: item.task.id, runId };
  }

  private async routeReview(r: RepositorySet, project: ManagedProject, item: ManagedTaskEntity, agents: Map<string, ManagementAgent>, step: ManagementStep | null) {
    if (step?.role !== "REVIEWER" || !providerPolicyEnabled(project.reviewPolicy)) return { step, fallback: false };
    const waiting = (agent: ManagementAgent) => Number(Boolean(agent.unavailableReason)
      || (agent.maxConcurrency !== null && agent.busyTasks >= agent.maxConcurrency));
    const candidates = [...agents.values()].filter(agent => agent.id !== project.managementPolicy.managerAgentId && agent.id !== project.managementPolicy.implementerAgentId
      && (!unclaimedRun(item)?.assignedAgentId || agent.id === step.agentId))
      .sort((a, b) => waiting(a) - waiting(b) || Number(b.id === step.agentId) - Number(a.id === step.agentId) || a.busyTasks - b.busyTasks || a.id.localeCompare(b.id));
    const choice = await chooseReviewer(r, project.id, project.reviewPolicy, item.runs, candidates.map(agent => agent.id));
    if (!choice) return { step: { ...step, holdReason: providerHold }, fallback: false };
    return { step: { ...step, agentId: choice.id }, fallback: choice.fallback };
  }

  private async dispatch(r: RepositorySet, context: RequestContext, project: ManagedProject, items: ManagedTaskEntity[], item: ManagedTaskEntity) {
    const { task: existing } = item;
    if (item.dispatch) throw new ConflictError("This step was already handed over");
    const agents = await this.agents(r, project, items);
    const step = nextStep(project, item, (id) => agents.get(id)?.unavailableReason === null);
    if (!step) throw new ConflictError(hasOpenRun(item) ? "This task still has an open agent run" : "This task is not waiting for a hand-over");
    const route = await this.routeReview(r, project, item, agents, step);
    if (route.step?.holdReason) return this.hold(r, context, item, { kind: "STUCK", reason: route.step.holdReason, request: null });
    if (route.step) step.agentId = route.step.agentId;
    const agent = agents.get(step.agentId);
    if (!agent || agent.unavailableReason) throw new ConflictError(`${agent?.name ?? "The agent"} cannot take this task because ${agent?.unavailableReason ?? "it was removed"}`);
    if (agent.maxConcurrency !== null && agent.busyTasks >= agent.maxConcurrency) throw new ConflictError(`${agent.name} is at capacity`);
    const unclaimed = unclaimedRun(item);
    if (!unclaimed && item.runs.length >= item.runLimit) throw new ConflictError(`This task has used all ${item.runLimit} of its agent runs`);
    const { implementationQueue, reviewHandoff, fixNeeded, reReview } = project.agentWorkflow;
    const starting = existing.status === "BACKLOG" || existing.status === implementationQueue;
    if (starting) {
      const waitingFor = blockers(existing);
      if (waitingFor.length) throw new ConflictError(`Task is blocked by incomplete dependencies: ${waitingFor.join(", ")}`);
      const { maxActiveTasks } = project.managementPolicy;
      if (items.filter((other) => other.task.id !== existing.id && isActive(project, other)).length >= maxActiveTasks) throw new ConflictError(`This project already has ${maxActiveTasks} active task${maxActiveTasks === 1 ? "" : "s"}`);
    }
    await assertAgentBudgetAllows(r, existing);

    const now = this.now();
    if (route.fallback) await postTaskNote(r, context, existing.id, providerFallback, now, this.newId);
    const status = starting ? implementationQueue : existing.status;
    const task = await r.tasks.update(existing.id, { status, assigneeId: step.agentId });
    // Runners start on the waiting statuses by themselves. In any other one they need a run to claim.
    const waiting = starting || [reviewHandoff, fixNeeded, reReview].includes(status);
    const run = unclaimed ?? (step.kind === "FIX" ? await this.escalateModel(r, context, project, task, now) : null) ?? (waiting ? null : await createQueuedRun(r, context, task, step.kind, null, now, this.newId));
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
    if (providerPolicyEnabled(project.reviewPolicy)) {
      for (const member of await r.memberships.list(project.id)) {
        if (member.kind === "AGENT" && !ids.includes(member.id)) ids.push(member.id);
      }
    }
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
