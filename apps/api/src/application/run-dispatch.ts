import type { AgentRunIntervention } from "@taskforge/contracts";
import { ValidationError } from "./errors.js";
import type { AgentRunEntity, TaskEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";

export async function requireRunnableAgent(r: RepositorySet, agentId: string | null, projectId: string) {
  if (!agentId) throw new ValidationError("Choose a configured agent before continuing the run");
  const agent = await r.users.findById(agentId);
  if (!agent || agent.deactivatedAt || agent.kind !== "AGENT" || !(await r.memberships.isMember(projectId, agentId))) throw new ValidationError("The selected agent is not a member of this project");
  const webhook = await r.users.getWebhookConfiguration(agentId);
  if (!webhook?.webhookUrl || !webhook.secretCiphertext) throw new ValidationError("The selected agent does not have a configured Smithy webhook");
  return agentId;
}

/** Offer an existing run to an agent's runner. The run keeps its id, so repeating this never starts a second run. */
export async function enqueueRun(r: RepositorySet, task: TaskEntity, projectKey: string, run: AgentRunEntity, agentId: string, action: AgentRunIntervention["action"] | undefined, operatorInput: string | null, now: string, id: string) {
  const payload = { id, event: "task.assigned", runId: run.id, runKind: run.kind, interventionAction: action, operatorInput, task: { id: task.id, number: task.number, title: task.title, description: task.description, definitionOfDone: task.definitionOfDone, status: task.status, priority: task.priority, type: task.type, branch: task.branch, projectId: task.projectId, projectKey, assigneeId: run.kind === "PLAN" ? task.assigneeId : agentId }, assignedBy: { id: "operator", name: "TaskForge intervention" }, timestamp: now };
  await r.webhookDeliveries.create({ id, agentId, taskId: task.id, eventType: "task.assigned", payload: JSON.stringify(payload), status: "PENDING", attemptCount: 0, nextAttemptAt: now, lockedUntil: null, lastAttemptAt: null, deliveredAt: null, failedAt: null, lastError: null, httpStatus: null, createdAt: now, updatedAt: now });
}
