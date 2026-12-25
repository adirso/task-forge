import { randomUUID } from "node:crypto";
import type { RequestContext } from "./context.js";
import type { AgentRunEntity, ProjectEntity, TaskEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";

export interface FixEscalation {
  outcome: NonNullable<AgentRunEntity["escalationStatus"]>;
  /** Agent that should take the fix instead of the normally routed one; null keeps normal routing. */
  agentId: string | null;
  model: string | null;
  reason: string;
}

/** Why an agent cannot take work in this project, apart from its workload, or null when it can. */
export async function agentUnavailableReason(r: RepositorySet, project: ProjectEntity, agentId: string): Promise<string | null> {
  const agent = await r.users.findById(agentId);
  if (!agent || agent.kind !== "AGENT" || !(await r.memberships.isMember(project.id, agentId))) return "it is no longer an agent member of this project";
  const webhook = await r.users.getWebhookConfiguration(agentId);
  if (!webhook?.webhookUrl || !webhook.secretCiphertext) return "it has no configured webhook";
  if (agent.capabilityProfileError) return "its capability profile is invalid";
  const profile = agent.capabilityProfile;
  if (!profile) return null;
  if (profile.availability !== "AVAILABLE") return `it is ${profile.availability.toLowerCase()}`;
  if (profile.health === "OFFLINE" || profile.health === "DEGRADED") return `it is ${profile.health.toLowerCase()}`;
  return null;
}

/** Why the project's escalation agent cannot take this task right now, or null when it can. */
async function unavailableReason(r: RepositorySet, project: ProjectEntity, task: TaskEntity, agentId: string): Promise<string | null> {
  const reason = await agentUnavailableReason(r, project, agentId);
  if (reason) return reason;
  const profile = (await r.users.findById(agentId))?.capabilityProfile;
  if (profile && task.assigneeId !== agentId && ((await r.tasks.activeAssignmentCounts([agentId])).get(agentId) ?? 0) >= profile.maxConcurrency) return "it is at capacity";
  return null;
}

/**
 * Apply the project's opt-in escalation policy to a fix request. `task` is the task as normal routing left it.
 * Returns null whenever normal routing should proceed untouched.
 */
export async function decideFixEscalation(r: RepositorySet, project: ProjectEntity, task: TaskEntity, fixRequests: number, operatorChoseAssignee = false): Promise<FixEscalation | null> {
  const policy = project.escalationPolicy;
  if (!policy || fixRequests < policy.afterFixRequests) return null;
  const assignee = task.assigneeId ? await r.users.findById(task.assigneeId) : null;
  // A human owns the fix, so no agent run is about to start.
  if (assignee?.kind === "HUMAN" && !operatorChoseAssignee) return null;
  const trigger = `Review requested changes ${fixRequests} time${fixRequests === 1 ? "" : "s"}; this project escalates from request ${policy.afterFixRequests}.`;
  const fallback = (why: string): FixEscalation => ({ outcome: "FALLBACK", agentId: null, model: null, reason: `${trigger} ${why}, so normal routing was used.` });
  if (operatorChoseAssignee) return fallback("The operator chose the assignee for this fix");
  if (policy.agentId) {
    const why = await unavailableReason(r, project, task, policy.agentId);
    if (why) return fallback(`The escalation agent ${(await r.users.findById(policy.agentId))?.name ?? "(removed)"} is unavailable because ${why}`);
    return { outcome: "ESCALATED", agentId: policy.agentId, model: policy.model, reason: trigger };
  }
  // Model-only escalation rides on the agent normal routing is about to dispatch.
  if (!assignee?.webhookUrl) return null;
  return { outcome: "ESCALATED", agentId: assignee.id, model: policy.model, reason: trigger };
}

/** Put the decision where people look: the task timeline and the audit trail. */
export async function recordFixEscalation(r: RepositorySet, context: RequestContext, task: TaskEntity, escalation: FixEscalation, runId: string | null, now: string, newId: () => string = randomUUID) {
  const agentName = escalation.agentId ? (await r.users.findById(escalation.agentId))?.name ?? "agent" : null;
  const body = escalation.outcome === "ESCALATED"
    ? `Fix run escalated to ${agentName}${escalation.model ? ` with model ${escalation.model}` : ""}. ${escalation.reason}`
    : `Fix run was not escalated. ${escalation.reason}`;
  await postTaskNote(r, context, task.id, body, now, newId);
  await r.activity.record({ projectId: task.projectId, taskId: task.id, actorId: context.actor.userId, action: escalation.outcome === "ESCALATED" ? "task.fix_escalated" : "task.fix_escalation_fallback", metadata: { runId, agentId: escalation.agentId, model: escalation.model, reason: escalation.reason } });
}

export async function postTaskNote(r: RepositorySet, context: RequestContext, taskId: string, body: string, now: string, newId: () => string = randomUUID) {
  await r.updates.create({ id: newId(), taskId, authorId: context.actor.userId, body, createdAt: now, updatedAt: now });
}
