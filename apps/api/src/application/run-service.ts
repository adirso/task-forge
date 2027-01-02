import { assertWorkAllowed } from "./work-pause.js";
import { mergeBase } from "./merge-target.js";
import { createHash, randomUUID } from "node:crypto";
import type { AgentRunDefer, AgentRunIntervention, RepairKind } from "@taskforge/contracts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import type { RequestContext } from "./context.js";
import type { AgentRunEntity, ProjectEntity, TaskEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";
import { persistInitialContextPack } from "./context-pack-service.js";
import { assertAgentBudgetAllows } from "./agent-usage-service.js";
import { postTaskNote, type FixEscalation } from "./fix-escalation.js";
import { isWaiting, nextAttemptAt, parkRun, resumeWaitingRun, waitsForRepair } from "./provider-wait.js";
import { enqueueRun, requireRunnableAgent } from "./run-dispatch.js";

/** Queue a fix run for a review that requested changes, honouring any escalation decision. */
export function createFixRun(r: RepositorySet, context: RequestContext, task: TaskEntity, escalation: FixEscalation | null, now: string, newId: () => string) {
  return createQueuedRun(r, context, task, "FIX", escalation, now, newId);
}

/** Queue a run for the task's assignee to claim. */
export async function createQueuedRun(r: RepositorySet, context: RequestContext, task: TaskEntity, kind: AgentRunEntity["kind"], escalation: FixEscalation | null, now: string, newId: () => string, repair: { kind: RepairKind; reason: string; startsAt: string } | null = null): Promise<AgentRunEntity> {
  await assertWorkAllowed(r, task.projectId);
  const assignee = task.assigneeId ? await r.users.findById(task.assigneeId) : null;
  const run = await r.runs.create({ id: newId(), taskId: task.id, projectId: task.projectId, requestedById: context.actor.userId, executedById: null, kind, status: "PENDING", controlState: "ACTIVE", controlVersion: 0, assignedAgentId: escalation?.agentId ?? (assignee?.kind === "AGENT" ? assignee.id : null), inputRequest: null, inputResponse: null, inputRequestedAt: null, inputAnsweredAt: null, takeoverById: null, attemptCount: 0, maxAttempts: 3, leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, timeoutAt: null, lastError: null, createdAt: now, updatedAt: now, completedAt: null, contextPackVersion: 0, contextPackFingerprint: null, requestedModel: escalation?.model ?? null, model: null, escalationStatus: escalation?.outcome ?? null, escalationReason: escalation?.reason ?? null, repairKind: repair?.kind ?? null, repairReason: repair?.reason ?? null, retryAt: repair?.startsAt ?? null });
  await persistInitialContextPack(r, run, context.actor.userId, now, newId);
  return run;
}

export class AgentRunApplicationService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now = () => new Date().toISOString(), private readonly newId = randomUUID) {}

  async expire() {
    return this.unitOfWork.run((r) => r.runs.expire(this.now()));
  }

  async create(context: RequestContext, taskId: string, input: { kind: AgentRunEntity["kind"]; agentId?: string; maxAttempts?: number; timeoutAt?: string | null }) {
    return this.unitOfWork.run(async (r) => {
      await r.runs.expire(this.now());
      const planning = input.kind === "PLAN";
      if (planning) await r.plans.lockTask(taskId);
      const task = await r.tasks.findById(taskId);
      if (!task) throw new NotFoundError("Task");
      const project = await this.authorize(r, context, task.projectId);
      if (planning) {
        if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && project.ownerId !== context.actor.userId)) throw new ForbiddenError("Only run controllers can start planning");
        if ((await r.runs.listForTask(taskId)).some(run => run.kind === "PLAN" && ["PENDING", "RUNNING"].includes(run.status))) throw new ConflictError("Planning is already active for this task");
        await requireRunnableAgent(r, input.agentId ?? null, task.projectId);
      }
      // The same step is already waiting, so a repeated event must not start it twice.
      const waiting = (await r.runs.listForTask(taskId)).find((run) => isWaiting(run) && run.kind === input.kind && run.assignedAgentId === task.assigneeId);
      if (waiting) return waiting;
      await assertWorkAllowed(r, task.projectId);
      await assertAgentBudgetAllows(r, task);
      const cycle = await r.runs.cycleState(taskId);
      if (!planning && cycle.count >= cycle.limit) throw new ValidationError("Task has reached the maximum autonomous delivery cycle limit");
      const now = this.now();
      const assignee = task.assigneeId ? await r.users.findById(task.assigneeId) : null;
      const run: AgentRunEntity = { id: this.newId(), taskId, projectId: task.projectId, requestedById: context.actor.userId, executedById: null, kind: input.kind, status: "PENDING", controlState: "ACTIVE", controlVersion: 0, assignedAgentId: planning ? input.agentId! : assignee?.kind === "AGENT" ? assignee.id : null, inputRequest: null, inputResponse: null, inputRequestedAt: null, inputAnsweredAt: null, takeoverById: null, attemptCount: 0, maxAttempts: Math.max(1, Math.min(10, input.maxAttempts ?? 3)), leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, timeoutAt: planning ? new Date(Date.parse(now) + 60 * 60_000).toISOString() : input.timeoutAt ?? null, lastError: null, createdAt: now, updatedAt: now, completedAt: null, contextPackVersion: 0, contextPackFingerprint: null };
      await r.runs.create(run);
      if (planning) await enqueueRun(r, task, project.key, run, input.agentId!, undefined, null, now, this.newId());
      await persistInitialContextPack(r, run, context.actor.userId, now, this.newId);
      return r.runs.findById(run.id);
    });
  }

  async list(context: RequestContext, taskId: string) {
    return this.unitOfWork.run(async (r) => { await r.runs.expire(this.now()); const task = await r.tasks.findById(taskId); if (!task) throw new NotFoundError("Task"); await this.authorize(r, context, task.projectId); const [runs, cycle] = await Promise.all([r.runs.listForTask(taskId), r.runs.cycleState(taskId)]); return { runs, cycle: { count: cycle.count, limit: cycle.limit, limitFailure: cycle.limitFailure } }; });
  }

  async forceCycle(context: RequestContext, taskId: string, requestId: string) {
    return this.unitOfWork.run(async (r) => {
      const task = await r.tasks.findById(taskId);
      if (!task) throw new NotFoundError("Task");
      const project = await this.authorize(r, context, task.projectId);
      if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && context.actor.userId !== project.ownerId)) throw new ForbiddenError("Only a project owner or administrator can force an additional delivery cycle");
      await assertWorkAllowed(r, task.projectId);
      const existing = await r.runs.findCycleGrant(requestId);
      let result;
      if (existing) {
        if (existing.taskId !== taskId) throw new ConflictError("Idempotency key is already used for another task");
        result = { grant: existing, created: false };
      } else {
        const cycle = await r.runs.cycleState(taskId);
        if (!cycle.limitFailure || !cycle.failureEventId) throw new ValidationError("The task does not have a current cycle-limit failure");
        result = await r.runs.grantCycle({ taskId, priorCount: cycle.count, newLimit: cycle.limit + 1, additionalRuns: 1, requestId, smithyEventId: cycle.failureEventId, actorId: context.actor.userId, createdAt: this.now() });
      }
      const assignee = task.assigneeId ? await r.users.findById(task.assigneeId) : null;
      if (!assignee || assignee.kind !== "AGENT") throw new ValidationError("The task must be assigned to a configured agent before forcing a cycle");
      const webhook = await r.users.getWebhookConfiguration(assignee.id);
      if (!webhook?.webhookUrl || !webhook.secretCiphertext) throw new ValidationError("The assigned agent does not have a configured Smithy webhook");
      if (result.created) await r.activity.record({ projectId: task.projectId, taskId, actorId: context.actor.userId, action: "task.agent_cycle_forced", metadata: { priorCount: result.grant.priorCount, newLimit: result.grant.newLimit } });
      return { grant: result.grant, duplicate: !result.created, agentId: assignee.id, webhook };
    });
  }

  async claim(context: RequestContext, runId: string, leaseMs = 60_000) {
    const result = await this.unitOfWork.run(async (r) => {
      await r.runs.expire(this.now());
      const run = await r.runs.findById(runId);
      if (!run) throw new NotFoundError("Agent run");
      const project = await this.authorize(r, context, run.projectId);
      if (context.actor.kind !== "AGENT") throw new ForbiddenError("Only agents can claim agent runs");
      const task = await r.tasks.findById(run.taskId);
      if (!task) throw new NotFoundError("Task");
      const { userId } = context.actor;
      if (isWaiting(run)) throw new ConflictError(`Agent run waits for ${waitsForRepair(run) ? "its automatic repair" : "a provider limit"} until ${run.retryAt}`);
      if (run.movedFromAgentId === userId && run.assignedAgentId !== userId) throw new ConflictError("Agent run moved to another agent because of a provider limit");
      await assertWorkAllowed(r, task.projectId);
      await assertAgentBudgetAllows(r, task);
      if (run.controlState !== "ACTIVE") throw new ValidationError("Agent run is paused or waiting for operator input");
      if (run.assignedAgentId && run.assignedAgentId !== userId) throw new ForbiddenError("Agent run is assigned to another agent");
      if (run.attemptCount >= run.maxAttempts) throw new ValidationError("Agent run has exhausted its retry budget");
      const now = this.now();
      const agent = await r.users.findById(userId);
      if (run.kind !== "PLAN" && agent?.cooldownUntil && agent.cooldownUntil > now && task.assigneeId === userId && ["PENDING", "FAILED"].includes(run.status)) {
        return { parked: await parkRun(r, project, task, run, { agentId: userId, until: agent.cooldownUntil, reason: agent.cooldownReason ?? "The provider's limit is not over yet.", attempted: false }, now, this.newId) };
      }
      const claimed = await r.runs.claim(runId, userId, now, new Date(Date.parse(now) + Math.max(5_000, Math.min(15 * 60_000, leaseMs))).toISOString());
      if (!claimed) throw new ValidationError("Agent run is already leased or no longer runnable");
      const targetBase = await mergeBase(r, project, task, run.kind === "IMPLEMENTATION" || run.kind === "FIX");
      return { run: { ...(await r.runs.findById(runId))!, targetBase } };
    });
    // Thrown only now, because an error inside the transaction would undo the wait.
    if (result.parked) throw new ConflictError(result.parked.retryAt ? `Agent run waits for a provider limit until ${result.parked.retryAt}` : "Agent run did not start because of a provider limit");
    return result.run!;
  }

  /** The lease owner reports a provider usage or rate limit. The run waits or moves to another agent instead of failing. */
  async defer(context: RequestContext, runId: string, input: AgentRunDefer) {
    return this.unitOfWork.run(async (r) => {
      const found = await r.runs.findById(runId);
      if (!found) throw new NotFoundError("Agent run");
      const project = await this.authorize(r, context, found.projectId);
      await r.plans.lockTask(found.taskId);
      const run = (await r.runs.findById(runId))!;
      if (run.controlVersion !== input.controlVersion || run.controlState !== "ACTIVE") throw new ConflictError("Agent run control decision superseded this worker");
      if (context.actor.kind !== "AGENT" || run.status !== "RUNNING" || run.leaseOwner !== context.actor.userId) throw new ForbiddenError("Only the current run lease owner can report a provider limit");
      const task = await r.tasks.findById(run.taskId);
      if (!task) throw new NotFoundError("Task");
      const now = this.now();
      const agentId = context.actor.userId;
      if (run.kind === "PLAN") throw new ValidationError("Planning cannot be transferred to a delivery agent");
      const reason = redact(input.reason);
      const until = nextAttemptAt(now, (run.retryCount ?? 0) + 1, input.retryAt ?? null);
      await r.users.setCooldown(agentId, { until, reason });
      return parkRun(r, project, task, run, { agentId, until, reason, attempted: true }, now, this.newId);
    });
  }

  /** Continue waiting runs whose time has come. The wait is stored here, so restarting a runner or the API loses nothing. */
  async resumeWaiting() {
    const waiting = await this.unitOfWork.run((r) => r.runs.listWaiting());
    const failures: unknown[] = [];
    for (const { id } of waiting) await this.unitOfWork.run((r) => resumeWaitingRun(r, id, this.now(), this.newId)).catch((error) => failures.push(error));
    // One broken run must not keep the others waiting.
    if (failures.length) throw failures[0];
  }

  async heartbeat(context: RequestContext, runId: string, controlVersion: number, leaseMs = 60_000) { return this.unitOfWork.run(async (r) => { await r.runs.expire(this.now()); const run = await r.runs.findById(runId); if (!run) throw new NotFoundError("Agent run"); await this.authorize(r, context, run.projectId); const now = this.now(); const ok = await r.runs.heartbeat(runId, context.actor.userId, controlVersion, now, new Date(Date.parse(now) + Math.max(5_000, Math.min(15 * 60_000, leaseMs))).toISOString()); if (!ok) { const current = await r.runs.findById(runId); if (current && (current.controlVersion !== controlVersion || current.controlState !== "ACTIVE")) throw new ConflictError("Agent run control decision superseded this worker"); throw new ValidationError("Agent run lease is stale"); } return r.runs.findById(runId); }); }

  /** The lease owner reports which model it is running; a different model than requested is a visible fallback. */
  async recordModel(context: RequestContext, runId: string, input: { model: string | null; controlVersion: number }) {
    return this.unitOfWork.run(async (r) => {
      const run = await r.runs.findById(runId);
      if (!run) throw new NotFoundError("Agent run");
      await this.authorize(r, context, run.projectId);
      if (context.actor.kind !== "AGENT" || run.leaseOwner !== context.actor.userId) throw new ForbiddenError("Only the current run lease owner can report its model");
      const model = input.model === null ? null : redact(input.model);
      const now = this.now();
      const missed = run.escalationStatus === "ESCALATED" && run.requestedModel && model !== run.requestedModel
        ? `Requested model ${run.requestedModel} is not available on the runner, so ${model ?? "its default model"} was used.`
        : null;
      const ok = await r.runs.recordModel(runId, context.actor.userId, input.controlVersion, { model, escalationStatus: missed ? "FALLBACK" : run.escalationStatus ?? null, escalationReason: missed ? `${run.escalationReason ?? ""} ${missed}`.trim() : run.escalationReason ?? null }, now);
      if (!ok) throw new ConflictError("Agent run control decision superseded this worker");
      if (missed) {
        await postTaskNote(r, context, run.taskId, `Fix run fell back to a different model. ${missed}`, now, this.newId);
        await r.activity.record({ projectId: run.projectId, taskId: run.taskId, actorId: context.actor.userId, action: "task.fix_escalation_fallback", metadata: { runId, requestedModel: run.requestedModel, model } });
      }
      return r.runs.findById(runId);
    });
  }

  async complete(context: RequestContext, runId: string, controlVersion: number, status: "SUCCEEDED" | "FAILED", error?: string | null) { return this.unitOfWork.run(async (r) => { await r.runs.expire(this.now()); const run = await r.runs.findById(runId); if (!run) throw new NotFoundError("Agent run"); await this.authorize(r, context, run.projectId); const now = this.now(); if (run.kind === "PLAN" && status === "SUCCEEDED" && !(await r.plans.listForTask(run.taskId)).some(plan => plan.sourceRunId === run.id)) {
      status = "FAILED";
      error = "Planning ended without submitting a plan";
    }
    if (!(await r.runs.complete(runId, context.actor.userId, controlVersion, status, now, error ?? null))) { const current = await r.runs.findById(runId); if (current && (current.controlVersion !== controlVersion || current.controlState !== "ACTIVE")) throw new ConflictError("Agent run control decision superseded this worker"); throw new ValidationError("Agent run lease is stale"); } await r.tokens.revokeRunCredential(runId, now); return r.runs.findById(runId); }); }

  async workState(context: RequestContext, scope: string) {
    return this.unitOfWork.run(async r => {
      if (scope !== "workspace") await this.authorize(r, context, scope);
      return r.runs.pauses(scope);
    });
  }

  async controlWork(context: RequestContext, scope: string, input: { paused: boolean; stopNow: boolean; reason: string }) {
    return this.unitOfWork.run(async r => {
      const actor = context.actor;
      const project = scope === "workspace" ? null : await this.authorize(r, context, scope);
      if (actor.kind !== "HUMAN" || (actor.role !== "ADMIN" && actor.userId !== project?.ownerId)) throw new ForbiddenError("Only a project owner or workspace administrator can control agent work");
      const previous = (await r.runs.pauses(scope)).find(p => p.scope === scope);
      if (!input.paused && !previous) return;
      const state = { scope, actor: actor.name ?? actor.userId, at: this.now(), reason: redact(input.reason), stopNow: input.paused && input.stopNow };
      if (!input.paused) await r.webhookDeliveries.staggerDue(scope, state.at, 2000);
      await r.runs.setPause(scope, input.paused ? state : null);
      if (state.stopNow) {
        for (const run of await r.runs.running(scope)) {
          const target = project ?? await this.authorize(r, context, run.projectId);
          const input = { action: "PAUSE" as const, controlVersion: run.controlVersion };
          const hash = createHash("sha256").update(JSON.stringify({ runId: run.id, ...input })).digest("hex");
          await this.applyIntervention(r, context, target, run, this.newId(), input, hash);
        }
      }
      const projects = project ? [project] : await r.projects.listAccessible(actor.userId, true, "all");
      for (const target of projects) {
        await r.activity.record({ projectId: target.id, actorId: actor.userId, action: input.paused ? "agent_work.paused" : "agent_work.resumed", metadata: state });
      }
    });
  }

  async intervene(context: RequestContext, runId: string, requestId: string, input: AgentRunIntervention) {
    return this.unitOfWork.run(async (r) => {
      const run = await r.runs.findById(runId);
      if (!run) throw new NotFoundError("Agent run");
      const project = await this.authorize(r, context, run.projectId);
      const payloadHash = createHash("sha256").update(JSON.stringify({ runId, ...input })).digest("hex");
      const existing = await r.runs.findIntervention(requestId);
      if (existing) {
        if (existing.runId !== runId || existing.action !== input.action || existing.payloadHash !== payloadHash) throw new ConflictError("Idempotency key is already used for another intervention");
        if (existing.actorId !== context.actor.userId) throw new ConflictError("Idempotency key is already used by another actor");
        return { run, duplicate: true };
      }

      const isRequest = input.action === "REQUEST_INPUT";
      if (isRequest) {
        if (context.actor.kind !== "AGENT" || run.leaseOwner !== context.actor.userId || run.status !== "RUNNING" || run.controlState !== "ACTIVE") throw new ForbiddenError("Only the current lease owner can request operator input");
      } else if (context.actor.kind !== "HUMAN" || (context.actor.role !== "ADMIN" && context.actor.userId !== project.ownerId)) {
        throw new ForbiddenError("Only a project owner or administrator can control an agent run");
      }
      return this.applyIntervention(r, context, project, run, requestId, input, payloadHash);
    });
  }

  /** Restart a failed run within its attempt limit for the project's manager, which has already been authorized. */
  async retry(r: RepositorySet, context: RequestContext, project: ProjectEntity, run: AgentRunEntity) {
    const input = { action: "RETRY", controlVersion: run.controlVersion } as const;
    return this.applyIntervention(r, context, project, run, `manager:${run.id}:${run.controlVersion}`, input, createHash("sha256").update(JSON.stringify({ runId: run.id, ...input })).digest("hex"));
  }

  private async applyIntervention(r: RepositorySet, context: RequestContext, project: ProjectEntity, run: AgentRunEntity, requestId: string, input: AgentRunIntervention, payloadHash: string) {
    const runId = run.id;
    const isRequest = input.action === "REQUEST_INPUT";
    if (run.controlVersion !== input.controlVersion) throw new ConflictError("Agent run changed; refresh it before applying this intervention");

    const now = this.now();
    if (["RETRY", "RESUME", "ANSWER", "REASSIGN"].includes(input.action)) await assertWorkAllowed(r, run.projectId);
    const update: Parameters<typeof r.runs.applyIntervention>[2] = {};
    let dispatchAgentId: string | null = null;
    let grantedAttempts = 0;
    if (input.action === "PAUSE") {
      if (run.controlState !== "ACTIVE" || !["PENDING", "RUNNING"].includes(run.status)) throw new ValidationError("Only an active run can be paused");
      Object.assign(update, { controlState: "PAUSED" });
    } else if (input.action === "RESUME") {
      if (run.controlState !== "PAUSED" && !isWaiting(run)) throw new ValidationError("Only a paused or waiting run can be resumed");
      dispatchAgentId = await requireRunnableAgent(r, run.assignedAgentId ?? run.executedById, run.projectId);
      Object.assign(update, { status: "PENDING", controlState: "ACTIVE", completedAt: null, lastError: null });
    } else if (input.action === "CANCEL") {
      if (["SUCCEEDED", "CANCELLED"].includes(run.status)) throw new ValidationError("Agent run is already terminal");
      Object.assign(update, { status: "CANCELLED", controlState: "ACTIVE", completedAt: now, lastError: "Cancelled by operator" });
    } else if (input.action === "RETRY") {
      if (run.status !== "FAILED") throw new ValidationError("Only a failed run can be retried");
      if (run.attemptCount >= run.maxAttempts) throw new ValidationError("Agent run has exhausted its retry budget");
      dispatchAgentId = await requireRunnableAgent(r, run.assignedAgentId ?? run.executedById, run.projectId);
      Object.assign(update, { status: "PENDING", controlState: "ACTIVE", completedAt: null, lastError: null });
    } else if (input.action === "REASSIGN") {
      if (["SUCCEEDED", "CANCELLED"].includes(run.status)) throw new ValidationError("A terminal run cannot be reassigned");
      dispatchAgentId = await requireRunnableAgent(r, input.agentId ?? null, run.projectId);
      Object.assign(update, { status: "PENDING", controlState: "ACTIVE", assignedAgentId: dispatchAgentId, completedAt: null, lastError: null });
    } else if (input.action === "REQUEST_INPUT") {
      Object.assign(update, { controlState: "WAITING_FOR_INPUT", inputRequest: redact(input.input!), inputResponse: null, inputRequestedAt: now, inputAnsweredAt: null });
    } else if (input.action === "ANSWER") {
      if (run.controlState !== "WAITING_FOR_INPUT") throw new ValidationError("This run is not waiting for input");
      dispatchAgentId = await requireRunnableAgent(r, run.assignedAgentId ?? run.executedById, run.projectId);
      // The next claim uses an attempt, so grant one: a question must not eat into the failure budget.
      grantedAttempts = 1;
      Object.assign(update, { status: "PENDING", controlState: "ACTIVE", maxAttempts: run.maxAttempts + grantedAttempts, inputResponse: redact(input.input!), inputAnsweredAt: now, completedAt: null, lastError: null });
    } else if (input.action === "TAKEOVER") {
      if (["SUCCEEDED", "CANCELLED"].includes(run.status)) throw new ValidationError("Agent run is already terminal");
      Object.assign(update, { status: "CANCELLED", controlState: "HUMAN_TAKEOVER", takeoverById: context.actor.userId, completedAt: now, lastError: "Human takeover" });
    }

    if (dispatchAgentId && run.kind === "PLAN") {
      update.timeoutAt = new Date(Date.parse(now) + 60 * 60_000).toISOString();
      await r.plans.lockTask(run.taskId);
      const others = await r.runs.listForTask(run.taskId);
      if (others.some(other => other.id !== run.id && other.kind === "PLAN" && ["PENDING", "RUNNING"].includes(other.status))) throw new ConflictError("Planning is already active for this task");
    }
    // Provider limits are counted again once a person has looked at the run.
    if (dispatchAgentId && context.actor.kind === "HUMAN") Object.assign(update, { retryCount: 0, retryReason: null });
    if (!(await r.runs.applyIntervention(runId, input.controlVersion, update, now))) throw new ConflictError("Agent run changed; refresh it before applying this intervention");
    const resultVersion = input.controlVersion + 1;
    await r.runs.recordIntervention({ requestId, runId, actorId: context.actor.userId, action: input.action, payloadHash, resultVersion, createdAt: now });
    await r.tokens.revokeRunCredential(runId, now);
    const task = await r.tasks.findById(run.taskId);
    if (!task) throw new NotFoundError("Task");
    if (run.kind !== "PLAN" && input.action === "REASSIGN" && dispatchAgentId) await r.tasks.update(task.id, { assigneeId: dispatchAgentId, updatedAt: now });
    // A person who sends the run on has seen the limit, so try right away.
    if (run.kind !== "PLAN" && dispatchAgentId && context.actor.kind === "HUMAN") await r.users.setCooldown(dispatchAgentId, null);
    if (run.kind !== "PLAN" && input.action === "TAKEOVER") await r.tasks.update(task.id, { assigneeId: context.actor.userId, updatedAt: now });
    await r.activity.record({ projectId: run.projectId, taskId: run.taskId, actorId: context.actor.userId, action: "agent_run.intervention", metadata: { runId, intervention: input.action, controlVersion: resultVersion, targetAgentId: dispatchAgentId, ...(grantedAttempts ? { grantedAttempts } : {}) } });
    if (isRequest) await r.notifications.notify({ userId: project.ownerId, projectId: run.projectId, taskId: run.taskId, type: "AGENT_INPUT_REQUESTED", title: "An agent needs your answer", message: `${context.actor.name ?? "An agent"} asked about “${task.title}”: ${update.inputRequest}` });
    if (dispatchAgentId) await enqueueRun(r, task, project.key, run, dispatchAgentId, input.action, input.action === "ANSWER" ? redact(input.input!) : null, now, this.newId());
    return { run: await r.runs.findById(runId), duplicate: false };
  }

  private async authorize(r: RepositorySet, context: RequestContext, projectId: string) { const project = await r.projects.findById(projectId); if (!project) throw new NotFoundError("Project"); if (context.actor.role !== "ADMIN" && !(await r.memberships.isMember(projectId, context.actor.userId))) throw new ForbiddenError("You are not a member of this project"); return project; }
}

export function redact(value: string) {
  return value.replace(/(authorization\s*:\s*bearer\s+|\b(?:token|password|secret|api[_-]?key)\s*[=:]\s*)([^\s,;]+)/gi, "$1[REDACTED]").replace(/\btfr?_[A-Za-z0-9_-]+\b/g, "tf_[REDACTED]").replace(/\b(?:sk|whsec)_[A-Za-z0-9_-]+\b/g, "[REDACTED]");
}
