import { randomUUID } from "node:crypto";
import { DEFAULT_AGENT_WORKFLOW, MAX_PROVIDER_WAITS } from "@taskforge/contracts";
import { providerFallback } from "./review-provider.js";
import { findSubstitute } from "./agent-eligibility.js";
import { ConflictError } from "./errors.js";
import { postTaskNote } from "./fix-escalation.js";
import type { AgentRunEntity, ProjectEntity, TaskEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";
import { enqueueRun, requireRunnableAgent } from "./run-dispatch.js";

const MINUTE = 60_000;
const FIRST_WAIT_MS = 5 * MINUTE;
const LONGEST_BACKOFF_MS = 60 * MINUTE;
/** A provider may name a reset days away. Look again at least daily, in case the limit was lifted earlier. */
const LONGEST_WAIT_MS = 24 * 60 * MINUTE;

export const isWaiting = (run: Pick<AgentRunEntity, "status" | "controlState" | "retryAt">) => run.status === "PENDING" && run.controlState === "ACTIVE" && Boolean(run.retryAt);

/** An automatic repair that has not started yet. A provider limit always leaves a reason. */
export const waitsForRepair = (run: Pick<AgentRunEntity, "status" | "controlState" | "retryAt" | "retryReason" | "repairKind">) => isWaiting(run) && Boolean(run.repairKind) && !run.retryReason;

/** The provider's own reset time when it gave a usable one, otherwise 5 minutes doubling up to an hour. */
export function nextAttemptAt(now: string, waits: number, providerResetsAt: string | null) {
  const start = Date.parse(now);
  const reset = providerResetsAt ? Date.parse(providerResetsAt) : NaN;
  const wait = reset > start ? Math.max(MINUTE, reset - start) : Math.min(LONGEST_BACKOFF_MS, FIRST_WAIT_MS * 2 ** (waits - 1));
  return new Date(start + Math.min(LONGEST_WAIT_MS, wait)).toISOString();
}

/** Whether the task already moved past this run, so running it again would repeat finished work. */
async function isHandedOff(r: RepositorySet, project: ProjectEntity, task: TaskEntity, run: AgentRunEntity) {
  const { reviewHandoff, reviewStart, reReview, approved, fixNeeded, fixStart } = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
  if (run.kind === "REVIEW" || run.kind === "RE_REVIEW") return [fixNeeded, fixStart].includes(task.status);
  return [reviewHandoff, reviewStart, reReview, approved].includes(task.status) && (await r.handoffs.findByRun(run.id))?.status === "PUBLISHED";
}

export interface ProviderLimit { agentId: string; until: string; reason: string; /** False when the agent was already waiting, so the provider was not asked again. */ attempted: boolean }

/** Take a run off a rate-limited agent: give it to another eligible agent, or let it wait. Past the cap it fails for a person to see. */
export async function parkRun(r: RepositorySet, project: ProjectEntity, task: TaskEntity, run: AgentRunEntity, limit: ProviderLimit, now: string, newId: () => string = randomUUID): Promise<AgentRunEntity> {
  const { agentId, until, reason, attempted } = limit;
  const actor = { actor: { userId: agentId, kind: "AGENT" as const, role: "MEMBER" as const, tokenScopes: null } };
  const waits = (run.retryCount ?? 0) + (attempted ? 1 : 0);
  const settle = async (update: Parameters<typeof r.runs.applyIntervention>[2], action: string, note: string, metadata: object = {}) => {
    if (!(await r.runs.applyIntervention(run.id, run.controlVersion, update, now))) throw new ConflictError("Agent run control decision superseded this worker");
    await r.tokens.revokeRunCredential(run.id, now);
    await postTaskNote(r, actor, task.id, note, now, newId);
    await r.activity.record({ projectId: task.projectId, taskId: task.id, actorId: agentId, action, metadata: { runId: run.id, waits, maxWaits: MAX_PROVIDER_WAITS, reason, ...metadata } });
    return (await r.runs.findById(run.id))!;
  };
  if (await isHandedOff(r, project, task, run)) return settle({ status: "SUCCEEDED", completedAt: now, retryReason: null }, "agent_run.finished_before_limit", `The agent met a provider limit after it had handed its work over, so the run is finished. ${reason}`);
  if (task.assigneeId !== agentId) return settle({ status: "FAILED", completedAt: now, lastError: `${reason} The task is assigned to someone else, so the run was not scheduled again.` }, "agent_run.provider_limit_failed", `The run stopped at a provider limit and will not continue, because the task is assigned to someone else. ${reason}`);
  if (waits > MAX_PROVIDER_WAITS) return settle({ status: "FAILED", completedAt: now, retryCount: waits, lastError: `${reason} The run already waited ${MAX_PROVIDER_WAITS} times, so a person needs to look at it.` }, "agent_run.provider_limit_failed", `The run met a provider limit again after waiting ${MAX_PROVIDER_WAITS} times. It stopped and needs a person. ${reason}`);

  // The interrupted claim used an attempt. A limit must not eat into the failure budget, so give it back.
  const shared = { status: "PENDING" as const, completedAt: null, lastError: null, retryReason: reason, retryCount: waits, maxAttempts: run.maxAttempts + (attempted ? 1 : 0) };
  // One move per run keeps two limited agents from passing it back and forth, and keeps every author on record.
  const substitute = run.movedFromAgentId ? null : await findSubstitute(r, project, task, run.kind, agentId, now);
  if (substitute) {
    const moved = await settle({ ...shared, assignedAgentId: substitute.id, movedFromProvider: run.provider ?? null, movedFromAgentId: agentId }, "agent_run.moved_for_provider_limit", `The run moved to ${substitute.name} because of a provider limit. ${reason}${substitute.providerFallback ? " " + providerFallback : ""}`, { targetAgentId: substitute.id });
    const reassigned = await r.tasks.update(task.id, { assigneeId: substitute.id });
    // The manager must see this as its own hand-over, or it would hand the step over once more.
    if (project.managementPolicy) await r.management.saveDispatch({ taskId: task.id, status: task.status, role: run.kind === "REVIEW" || run.kind === "RE_REVIEW" ? "REVIEWER" : "IMPLEMENTER", agentId: substitute.id, dispatchedAt: now });
    await enqueueRun(r, reassigned, project.key, moved, substitute.id, "REASSIGN", null, now, newId());
    return moved;
  }
  return settle({ ...shared, assignedAgentId: agentId, retryAt: until }, "agent_run.waiting_for_provider", `The run is waiting for a provider limit and continues by itself at ${until}${attempted ? ` (wait ${waits} of ${MAX_PROVIDER_WAITS})` : ""}. ${reason}`, { retryAt: until });
}

/** Offer a waiting run again once its time has come, or end it when the task no longer needs it. */
export async function resumeWaitingRun(r: RepositorySet, runId: string, now: string, newId: () => string = randomUUID) {
  const found = await r.runs.findById(runId);
  if (!found) return;
  await r.plans.lockTask(found.taskId);
  // Read again under the lock: another server or a person may have been faster.
  const run = await r.runs.findById(runId);
  const task = await r.tasks.findById(found.taskId);
  const project = await r.projects.findById(found.projectId);
  if (!run || !isWaiting(run) || !task || !project) return;
  const cause = waitsForRepair(run) ? "to start an automatic repair" : "for a provider limit";
  const finish = (update: Parameters<typeof r.runs.applyIntervention>[2]) => r.runs.applyIntervention(run.id, run.controlVersion, { completedAt: now, ...update }, now);
  if (["CANCELLED", "DONE"].includes(task.status)) return void await finish({ status: "CANCELLED", lastError: `The task was closed while this run waited ${cause}` });
  if (task.assigneeId !== run.assignedAgentId || (await r.runs.listForTask(task.id)).find(candidate => candidate.kind !== "PLAN")?.id !== run.id) return void await finish({ status: "CANCELLED", lastError: `Other work on the task replaced this run while it waited ${cause}` });
  if (await isHandedOff(r, project, task, run)) return void await finish({ status: "SUCCEEDED" });
  const { fixNeeded, fixStart } = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
  if (waitsForRepair(run) && ![fixNeeded, fixStart].includes(task.status)) return void await finish({ status: "CANCELLED", lastError: "The task left the fix step before this automatic repair started" });
  if (run.retryAt! > now || project.archivedAt) return;
  try { await requireRunnableAgent(r, run.assignedAgentId, project.id); }
  catch (error) { return void await finish({ status: "FAILED", lastError: `The run could not continue after waiting ${cause}: ${error instanceof Error ? error.message : "its agent is unavailable"}` }); }
  if (await r.runs.applyIntervention(run.id, run.controlVersion, { retryAt: null }, now)) await enqueueRun(r, task, project.key, run, run.assignedAgentId!, "RESUME", null, now, newId());
}
