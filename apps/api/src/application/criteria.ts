import type { Criterion, TaskUpdate } from "@taskforge/contracts";
import type { RequestContext } from "./context.js";
import type { RepositorySet } from "./repositories.js";
import type { TaskEntity } from "./models.js";
import { ForbiddenError, ValidationError } from "./errors.js";

export function numberCriteria(texts: string[], previous: Criterion[] = []) {
  return texts.map((text, i) => previous[i]?.text === text ? previous[i] : { number: i + 1, text });
}

export async function clearStaleProof(r: RepositorySet, task: TaskEntity, head: string | null) {
  if (!task.criteria?.some(item => item.proof && item.proof.headSha !== head)) return;
  const criteria = task.criteria.map(item => item.proof?.headSha === head ? item : { number: item.number, text: item.text });
  await r.tasks.update(task.id, { criteria });
}

async function currentHead(r: RepositorySet, id: string) {
  const published = await r.handoffs.latestPublished(id);
  const gate = await r.gates.findByTask(id);
  return gate && (!published || (gate.headRecordedAt ?? gate.updatedAt) > published.updatedAt) ? gate.headSha : published?.headSha;
}

export async function assertCriteria(r: RepositorySet, task: TaskEntity, approval: boolean, expectedHead?: string | null) {
  if (!task.criteria?.length) return;
  const head = await currentHead(r, task.id);
  if (!head || (expectedHead && head !== expectedHead)) throw new ValidationError("Acceptance criteria require the current published or gate head");
  for (const item of task.criteria) {
    if (item.proof?.headSha !== head) throw new ValidationError(`Criterion ${item.number} requires evidence or a not verified reason for ${head}`);
    if (approval && (item.review?.headSha !== head || item.review.decision !== "ACCEPTED")) {
      throw new ValidationError(`Criterion ${item.number} must be accepted for ${head}`);
    }
  }
}

export async function changeCriteria(r: RepositorySet, task: TaskEntity, context: RequestContext,
  input: Pick<TaskUpdate, "acceptanceCriteria" | "criterionProof" | "criterionReview">, now: string, newId: () => string) {
  const { acceptanceCriteria, criterionProof: proof, criterionReview: review } = input;
  if ([acceptanceCriteria, proof, review].filter(Boolean).length > 1) throw new ValidationError("Send one criterion operation at a time");
  if (acceptanceCriteria) {
    if (context.actor.kind !== "HUMAN") throw new ForbiddenError("Propose criteria through a plan for human approval");
    return numberCriteria(acceptanceCriteria, task.criteria);
  }
  const change = proof ?? review;
  if (!change) return task.criteria;
  const criteria = [...(task.criteria ?? [])];
  const item = criteria[change.number - 1];
  if (!item) throw new ValidationError("Unknown criterion number");
  if (change.headSha !== await currentHead(r, task.id)) throw new ValidationError("Criterion head does not match the current commit");
  if (proof) {
    if (proof.type === "ARTIFACT" && !(await r.artifacts.listForTask(task.id)).some(a => a.id === proof.value && a.headSha === proof.headSha)) {
      throw new ValidationError("Artifact must belong to this task and commit");
    }
    if (item.proof?.headSha !== proof.headSha || item.proof.type !== proof.type || item.proof.value !== proof.value) {
      criteria[item.number - 1] = { number: item.number, text: item.text, proof };
    }
  }
  if (review) {
    const actor = context.actor;
    if (actor.kind !== "HUMAN") {
      const run = context.actor.credentialRunId ? await r.runs.findById(context.actor.credentialRunId) : null;
      const reviewing = run && run.taskId === task.id && ["REVIEW", "RE_REVIEW"].includes(run.kind) && run.leaseOwner === actor.userId;
      if (!reviewing && !actor.tokenScopes?.includes("task:gate:approve")) throw new ForbiddenError("Reviewer capability required");
      const policy = (await r.projects.findById(task.projectId))!.reviewPolicy;
      if (policy.allowedReviewerAgentIds.length && !policy.allowedReviewerAgentIds.includes(actor.userId)) throw new ForbiddenError("Reviewer is not allowed");
      if (policy.requireIndependentReview) {
        const published = await r.handoffs.findPublishedByTaskHead(task.id, review.headSha);
        const implementation = published && await r.runs.findById(published.runId);
        if (!implementation?.executedById || implementation.executedById === actor.userId || await implementedSharedTask(r, task.id, actor.userId)) throw new ForbiddenError("Independent reviewer required");
      }
    }
    if (item.proof?.headSha !== review.headSha) throw new ValidationError("Provide proof or a reason before review");
    if (review.decision === "REJECTED" && item.review?.decision !== "REJECTED") {
      await r.findings.create({
        id: newId(), taskId: task.id, runId: context.actor.credentialRunId ?? null, authorId: actor.userId, severity: "P2",
        title: `Criterion ${item.number} rejected: ${item.text}`.slice(0, 240),
        body: [review.headSha, item.text, review.comment].filter(Boolean).join("\n"),
        filePath: null, lineNumber: null, disposition: "OPEN", dispositionById: null, dispositionReason: null,
        decisionOwnerId: null, dueAt: null, createdAt: now, updatedAt: now,
      });
    }
    criteria[item.number - 1] = { ...item, review: { ...review, reviewerId: actor.userId } };
  }
  return criteria;
}

/** Escalation or a provider limit hands the branch to a second implementer, but the first one's commits are still in the head. */
export async function implementedSharedTask(r: RepositorySet, taskId: string, agentId: string) {
  const runs = await r.runs.listForTask(taskId);
  if (!runs.some((run) => run.escalationStatus || run.movedFromAgentId)) return false;
  for (const run of runs) {
    // An agent that was moved off a run may already have pushed part of it.
    if (run.movedFromAgentId === agentId && ["IMPLEMENTATION", "FIX"].includes(run.kind)) return true;
    if (run.executedById === agentId && ["IMPLEMENTATION", "FIX"].includes(run.kind) && (await r.handoffs.findByRun(run.id))?.status === "PUBLISHED") return true;
  }
  return false;
}
