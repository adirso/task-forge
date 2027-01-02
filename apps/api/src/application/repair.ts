import { redact } from "./context-pack-service.js";
import type { ReviewFeedback } from "@taskforge/contracts";
import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_AGENT_WORKFLOW, MAX_REPAIRS, type GateRepair, type RepairKind } from "@taskforge/contracts";
import { assertAgentBudgetAllows } from "./agent-usage-service.js";
import type { RequestContext } from "./context.js";
import { ValidationError } from "./errors.js";
import { agentUnavailableReason, postTaskNote } from "./fix-escalation.js";
import { managedHandOverRole } from "./managed-hand-over.js";
import type { ProjectEntity, TaskEntity, TaskGateEntity } from "./models.js";
import { nextAttemptAt } from "./provider-wait.js";
import type { RepositorySet } from "./repositories.js";
import { createQueuedRun } from "./run-service.js";

const NONE: GateRepair = { mergeConflict: false, attempts: { CHECKS: 0, CONFLICT: 0, REVIEW: 0 }, latest: null };

/** Required checks as reported for the gate's own commit. */
const currentChecks = (gate: Pick<TaskGateEntity, "headSha" | "requiredChecks" | "checks">) => gate.checks.filter((check) => check.headSha === gate.headSha && gate.requiredChecks.includes(check.name));

/** The repair history after new evidence. Once a problem is gone, its next occurrence may be repaired again. */
export function trackRepair(previous: Pick<TaskGateEntity, "headSha" | "repair"> | null, evidence: Pick<TaskGateEntity, "headSha" | "requiredChecks" | "checks">, mergeConflict: boolean | undefined): GateRepair {
  const repair = structuredClone(previous?.repair ?? NONE);
  repair.attempts.REVIEW ??= 0; // Existing gates predate review repairs.
  // GitHub needs a moment to work out conflicts, and says nothing until then. An older commit's conflict says nothing about a new one.
  if (mergeConflict !== undefined) repair.mergeConflict = mergeConflict;
  else if (previous?.headSha !== evidence.headSha) repair.mergeConflict = false;
  const checks = currentChecks(evidence);
  // A required check that has not reported for this commit is still open, even when it passed on an older one.
  const checksPass = evidence.requiredChecks.length > 0 && evidence.requiredChecks.every((name) => checks.some((check) => check.name === name)) && checks.every((check) => check.status === "PASS");
  const solved: Record<Exclude<RepairKind, "REVIEW">, boolean> = { CHECKS: checksPass, CONFLICT: mergeConflict === false };
  for (const kind of ["CHECKS", "CONFLICT"] as const) if (solved[kind]) {
    repair.attempts[kind] = 0;
    if (repair.latest?.kind === kind) repair.latest = null;
  }
  return repair;
}

function describeProblem(gate: TaskGateEntity, repair: GateRepair): { kind: RepairKind; reason: string } | null {
  const failed = currentChecks(gate).filter((check) => check.status === "FAIL").map((check) => `${check.name}${check.detailsUrl ? ` (${check.detailsUrl})` : ""}`);
  const checks = failed.length ? `Required checks failed on commit ${gate.headSha}: ${failed.join(", ")}.` : "";
  if (repair.mergeConflict) return { kind: "CONFLICT", reason: `Commit ${gate.headSha} has merge conflicts with ${gate.delivery?.baseRef ?? "the target branch"}.${checks ? ` ${checks}` : ""}` };
  return checks ? { kind: "CHECKS", reason: checks } : null;
}

/**
 * Send a pull request that fails its checks or conflicts with its target back to the agent that wrote it.
 * Every new report calls this again, so it only acts while the task waits for review or merging and nobody is working on it.
 */
export async function repairPullRequest(r: RepositorySet, context: RequestContext, project: ProjectEntity, task: TaskEntity, gate: TaskGateEntity, now: string, feedback?: ReviewFeedback[], newId: () => string = randomUUID, verification = false): Promise<TaskGateEntity> {
  const repair = gate.repair;
  if (!repair || task.pullRequestState === "CLOSED" || project.archivedAt || task.pullRequestState === "MERGED" || gate.delivery?.status === "MERGED") return gate;
  const checks = verification ? { kind: "CHECKS" as const, reason: "Runner verification failed on " + gate.headSha + ". See the verified by runner artifact." } : describeProblem(gate, repair);
  // Only an explicit snapshot can withdraw feedback. Evidence-only reports omit it.
  if (feedback) {
    const active = new Set(feedback.map(item => reviewFindingId(task, item)));
    for (const finding of await r.findings.listForTask(task.id)) {
      if (finding.disposition !== "OPEN" || active.has(finding.id)) continue;
      const sourceId = finding.dispositionReason?.match(/^GitHub review source: (.+)$/)?.[1];
      // Bind the source to this task and PR, even if the assignee has changed.
      if (!sourceId || reviewFindingId(task, { sourceId }) !== finding.id) continue;
      const reason = "GitHub no longer reports this change request.";
      const updated = await r.findings.dispose(finding.id, "ACCEPTED", context.actor.userId, reason, null, null, now);
      if (updated) await r.activity.record({ projectId: project.id, taskId: task.id, actorId: context.actor.userId,
        action: "task.finding_disposed", metadata: { findingId: finding.id, disposition: "ACCEPTED", reason } });
    }
  }
  if (!feedback?.length && !checks) return gate;
  const { reviewHandoff, reviewStart, reReview, approved, fixNeeded } = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
  const flow = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
  const eligible = verification ? [flow.implementationStart, flow.fixStart] : [reviewHandoff, reviewStart, reReview, approved];
  if (!eligible.includes(task.status)) return gate;
  const runs = (await r.runs.listForTask(task.id)).filter(run => run.kind !== "PLAN");
  if (runs.some((run) => run.status === "PENDING" || run.status === "RUNNING")) return gate;
  // A person who has the task decides for themselves.
  const assignee = task.assigneeId ? await r.users.findById(task.assigneeId) : null;
  const implementerId = gate.implementationAgentId ?? runs.find((run) => run.executedById && ["IMPLEMENTATION", "FIX"].includes(run.kind))?.executedById;
  const implementer = implementerId ? await r.users.findById(implementerId) : null;
  // Gate recording locks the task. Stable IDs survive retries, dispositions and head changes.
  const pending = new Map<string, ReviewFeedback>();
  for (const item of feedback ?? []) {
    const id = reviewFindingId(task, item);
    if (!pending.has(id) && !await r.findings.findById(id)) pending.set(id, item);
  }
  const problem = pending.size ? { kind: "REVIEW" as const, reason: `GitHub reviewers requested changes on ${gate.headSha}. Address the ${pending.size} new findings. ${checks?.reason ?? ""}`.trim() } : checks;
  if (!problem) return gate;
  const { kind, reason } = problem;
  const stopped = repair.latest?.status === "STOPPED" && repair.latest.kind === kind && repair.latest.headSha === gate.headSha;
  const agent = assignee?.kind !== "HUMAN" && implementer?.kind === "AGENT" ? implementer : null;
  const cap = repair.attempts[kind] >= MAX_REPAIRS[kind] ? `it was already repaired ${MAX_REPAIRS[kind]} time${MAX_REPAIRS[kind] === 1 ? "" : "s"} in a row` : null;
  const obstacle = agent && !stopped ? await findObstacle(r, project, task, cap, fixNeeded, agent.id, agent.name) : null;

  // Only a queued fix can supply the published handoff required by FIX_NEEDED.
  const manual = !agent || stopped || !!obstacle;
  for (const [id, item] of pending) {
    const finding = await r.findings.create({
      id, taskId: task.id, authorId: context.actor.userId, runId: gate.implementationRunId,
      title: "GitHub change request", severity: "P2", body: redact(item.body.replace(/\b(?:github_pat_[\w]+|Bearer\s+[^\s,;]+)/gi, "[REDACTED]")),
      filePath: item.filePath ? redact(item.filePath) : null, lineNumber: item.lineNumber,
      disposition: manual ? "OPEN" : "FIX_NEEDED", dispositionById: manual ? null : context.actor.userId,
      dispositionReason: manual ? `GitHub review source: ${item.sourceId}` : "Changes requested on the pull request",
      decisionOwnerId: null, dueAt: null, createdAt: now, updatedAt: now,
    });
    await r.activity.record({ projectId: project.id, taskId: task.id, actorId: context.actor.userId,
      action: "task.finding_created", metadata: { findingId: id, severity: "P2" } });
    if (manual) {
      const location = finding.filePath ? ` (${finding.filePath}${finding.lineNumber ? `:${finding.lineNumber}` : ""})` : "";
      await postTaskNote(r, context, task.id, `Merge is waiting for a GitHub change request${location}. Resolve the thread or ask the reviewer to approve after fixing it.\n\nUntrusted GitHub review text\n${finding.body}`, now, newId);
    }
  }
  if (!agent || stopped) return gate;
  if (obstacle) {
    const saved = await r.gates.save({ ...gate, repair: { ...repair, latest: { kind, status: "STOPPED", headSha: gate.headSha, reason: `${reason} It was not sent back automatically because ${obstacle}.`, runId: null, at: now } }, updatedAt: now });
    const message = saved.repair!.latest!.reason;
    if (project.availableStatuses.includes("PENDING_DECISION")) await r.tasks.update(task.id, { status: "PENDING_DECISION" });
    await postTaskNote(r, context, task.id, `This pull request needs a person. ${message}`, now, newId);
    await r.notifications.notify({ userId: project.ownerId, projectId: project.id, taskId: task.id, type: "TASK_UPDATED", title: "A pull request needs your help", message: `“${task.title}”: ${message}` });
    await r.activity.record({ projectId: project.id, taskId: task.id, actorId: context.actor.userId, action: "task.repair_stopped", metadata: { kind, headSha: gate.headSha, reason: message } });
    return saved;
  }

  const attempts = { ...repair.attempts, [kind]: repair.attempts[kind] + 1 };
  const startsAt = nextAttemptAt(now, attempts[kind], null);
  // The note comes first, so the run's stored context includes it.
  await postTaskNote(r, context, task.id, `Sent back to ${agent.name} for repair (${attempts[kind]} of ${MAX_REPAIRS[kind]}), which starts by itself at ${startsAt}. ${reason} The new commit needs a fresh review and approval.`, now, newId);
  const role = await managedHandOverRole(r, project, { ...task, status: fixNeeded });
  const updated = await r.tasks.update(task.id, { status: fixNeeded, assigneeId: agent.id });
  // The run waits in the database. The sweep that continues waiting runs offers it to the agent once it is due.
  const run = await createQueuedRun(r, context, updated, "FIX", null, now, newId, { kind, reason, startsAt });
  if (role) await r.management.saveDispatch({ taskId: task.id, status: fixNeeded, role, agentId: agent.id, dispatchedAt: now });
  // Otherwise the old commit could still merge while it is being replaced.
  await r.gates.invalidateApprovals(task.id);
  const saved = await r.gates.save({ ...gate, approvals: [], approvedHeadSha: null, approvedById: null, approvedAt: null, mergedHeadSha: null, mergedById: null, mergedAt: null, delivery: gate.delivery ? { ...gate.delivery, status: "WAITING", error: null } : null, repair: { ...repair, attempts, latest: { kind, status: "STARTED", headSha: gate.headSha, reason, runId: run.id, at: now } }, updatedAt: now });
  await r.activity.record({ projectId: project.id, taskId: task.id, actorId: context.actor.userId, action: "task.repair_started", metadata: { kind, headSha: gate.headSha, runId: run.id, agentId: agent.id, attempt: attempts[kind], maxAttempts: MAX_REPAIRS[kind], startsAt, reason } });
  return saved;
}

/** Why no repair may start, or null when it may. */
async function findObstacle(r: RepositorySet, project: ProjectEntity, task: TaskEntity, capReached: string | null, fixStatus: TaskEntity["status"], agentId: string, agentName: string): Promise<string | null> {
  if (capReached) return capReached;
  if (!project.availableStatuses.includes(fixStatus)) return `the status ${fixStatus} is not enabled in this project`;
  if (!task.branch?.trim()) return "the task has no branch";
  const unavailable = await agentUnavailableReason(r, project, agentId);
  if (unavailable) return `${agentName} cannot take it: ${unavailable}`;
  const cycle = await r.runs.cycleState(task.id);
  if (cycle.count >= cycle.limit) return `the task has used all ${cycle.limit} of its agent runs`;
  try { await assertAgentBudgetAllows(r, task); }
  catch (error) { if (error instanceof ValidationError) return error.message; throw error; }
  return null;
}

export function reviewFindingId(task: TaskEntity, item: Pick<ReviewFeedback, "sourceId">) {
  const hash = createHash("sha256").update(JSON.stringify([task.id, task.pullRequestUrl, item.sourceId])).digest("hex");
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
}

export async function repairVerification(r: RepositorySet, context: RequestContext, project: ProjectEntity,
  task: TaskEntity, runId: string, headSha: string, now: string) {
  const previous = await r.gates.findByTask(task.id);
  const gate: TaskGateEntity = {
    taskId: task.id, headSha, requiredChecks: [], requiredArtifactTypes: [], checks: [],
    approvals: [], approvedHeadSha: null, approvedById: null, approvedAt: null,
    mergedHeadSha: null, mergedById: null, mergedAt: null, updatedAt: now,
    ...(previous?.headSha === headSha ? previous : {}),
    implementationRunId: runId, implementationAgentId: context.actor.userId,
    repair: previous?.repair ?? structuredClone(NONE),
  };
  await repairPullRequest(r, context, project, task, gate, now, undefined, randomUUID, true);
}
