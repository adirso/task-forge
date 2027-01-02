import { randomUUID } from "node:crypto";
import { TASK_REVIEW_STATUSES, captureStage, type CaptureStage } from "@taskforge/contracts";
import type { RequestContext } from "./context.js";
import { ValidationError } from "./errors.js";
import { postTaskNote } from "./fix-escalation.js";
import type { AgentArtifactSummary, ProjectEntity, TaskEntity, UserEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";
import { createFixRun } from "./run-service.js";
import { enqueueTaskStatusWebhook } from "./transition-effects.js";

export type ProofEvidence = Pick<AgentArtifactSummary, "type" | "name" | "metadata">;

const UI_EXTENSION = /\.(css|scss|sass|less|html|jsx|tsx|vue|svelte|astro)$/;
/** Plain scripts count only in directories that are served or rendered directly. */
const UI_SCRIPT = /^(public|components|pages)\/.*\.(js|mjs|ts)$/;
const TEST_DIRECTORIES = new Set(["test", "tests", "__tests__", "e2e"]);

export function isUiFile(file: string) {
  const parts = file.toLowerCase().split("/");
  const path = parts.join("/");
  const name = parts.pop()!;
  if (parts.some((part) => TEST_DIRECTORIES.has(part)) || /\.(test|spec|stories)\./.test(name)) return false;
  return UI_EXTENSION.test(name) || (UI_SCRIPT.test(path) && !parts.includes("api"));
}

/** Captures a change still needs. `evidence` must already be limited to one head SHA. */
export function missingCaptures(evidence: ProofEvidence[]): CaptureStage[] {
  const changed = evidence.filter((item) => item.type === "CHANGED_FILES").map((item) => item.metadata as { files: string[]; added?: string[] });
  const uiFiles = changed.flatMap((item) => item.files).filter(isUiFile);
  if (!uiFiles.length) return [];
  const added = new Set(changed.flatMap((item) => item.added ?? []));
  const required: CaptureStage[] = uiFiles.some((file) => !added.has(file)) ? ["BEFORE", "AFTER"] : ["AFTER"];
  const present = new Set(evidence.filter((item) => item.type === "SCREENSHOT").map(captureStage));
  return required.filter((stage) => !present.has(stage));
}

const DESCRIPTIONS: Record<CaptureStage, string> = { BEFORE: "a \"before\" capture of the original UI", AFTER: "an \"after\" capture of the changed UI" };
const describe = (missing: CaptureStage[]) => missing.map((stage) => DESCRIPTIONS[stage]).join(" and ");

export class VisualProofError extends ValidationError {
  constructor(readonly taskId: string, readonly headSha: string, readonly missing: CaptureStage[], outcome: string | null = null) {
    super(`Visual proof is missing for this PR head: ${describe(missing)}.${outcome ? ` ${outcome}` : ""}`);
    this.name = "VisualProofError";
  }
}

/** Reject a UI change that has no captures for this exact head. */
export async function assertVisualProof(r: RepositorySet, taskId: string, headSha: string) {
  const head = headSha.toLowerCase();
  const artifacts = await r.artifacts.listForTask(taskId);
  // A head pushed without a file list is judged by the latest list, so omitting it is not a way around the check.
  const listHead = artifacts.some((item) => item.type === "CHANGED_FILES" && item.headSha === head) ? head : artifacts.find((item) => item.type === "CHANGED_FILES")?.headSha;
  const missing = missingCaptures(artifacts.filter((item) => item.type === "CHANGED_FILES" ? item.headSha === listHead : item.headSha === head));
  if (missing.length) throw new VisualProofError(taskId, head, missing);
}

/** For a handoff, everything in the web app counts as UI, on top of the UI files recognised elsewhere. */
const isHandoffUiFile = (file: string) => /^(\.\/)?apps\/web\//i.test(file) || isUiFile(file);

/** Reject an agent's review handoff until its run shows what the head changed and, for UI files, both captures. */
export async function assertHandoffProof(r: RepositorySet, runId: string, headSha: string) {
  const head = headSha.toLowerCase();
  const evidence = (await r.artifacts.listForRun(runId)).filter((item) => item.headSha === head);
  const upload = `POST /api/runs/${runId}/artifacts`;
  const changed = evidence.filter((item) => item.type === "CHANGED_FILES");
  // The API cannot read the repository, so without this list a UI change would go unnoticed.
  if (!changed.length) throw new ValidationError(`Review handoff requires a CHANGED_FILES artifact for head SHA ${head}. Upload the files this branch changes with ${upload}, then retry.`);
  const uiFile = changed.flatMap((item) => (item.metadata as { files: string[] }).files).find(isHandoffUiFile);
  if (!uiFile) return;
  const present = new Set(evidence.filter((item) => item.type === "SCREENSHOT").map(captureStage));
  const missing = (["BEFORE", "AFTER"] as const).filter((stage) => !present.has(stage));
  if (missing.length) throw new ValidationError(`Review handoff requires screenshots because head SHA ${head} changes UI files (such as ${uiFile}). Missing: ${describe(missing)}. Upload each as a SCREENSHOT artifact with ${upload}. If you cannot capture them, request input or record the failure, and leave the task in progress.`);
}

/** A status change names no commit, so use the newest head TaskForge has evidence for. */
export async function assertVisualProofForTask(r: RepositorySet, taskId: string) {
  const changed = (await r.artifacts.listForTask(taskId)).find((item) => item.type === "CHANGED_FILES");
  if (!changed) return;
  const gate = await r.gates.findByTask(taskId);
  await assertVisualProof(r, taskId, gate && gate.updatedAt > changed.createdAt ? gate.delivery?.reviewedHead ?? gate.headSha : changed.headSha);
}

/** Run an approval; when it fails for missing proof, act on that after the approval has rolled back. */
export async function withVisualProofRequest<T>(unitOfWork: UnitOfWork, context: RequestContext, work: () => Promise<T>, now: () => string, newId: () => string = randomUUID): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof VisualProofError)) throw error;
    const outcome = await unitOfWork.run((r) => requestVisualProof(r, context, error, now, newId));
    throw new VisualProofError(error.taskId, error.headSha, error.missing, outcome);
  }
}

const REQUESTED = "task.visual_proof_requested";

/** Ask the implementing agent once per task; after that a human decides. */
async function requestVisualProof(r: RepositorySet, context: RequestContext, error: VisualProofError, now: () => string, newId: () => string): Promise<string | null> {
  // Lock first so that simultaneous approvals cannot both send a request.
  await r.plans.lockTask(error.taskId);
  const task = await r.tasks.findById(error.taskId);
  const project = task && await r.projects.findById(task.projectId);
  // Outside review the proof is already being worked on, or a human already has it.
  if (!task || !project || !(TASK_REVIEW_STATUSES as readonly string[]).includes(task.status)) return null;

  const fixStatus = (["FIX_NEEDED", "IN_PROGRESS"] as const).find((status) => project.availableStatuses.includes(status));
  const implementer = await findImplementer(r, project, task, error.headSha);
  const cycle = await r.runs.cycleState(task.id);
  const metadata = { headSha: error.headSha, missing: error.missing };
  if (fixStatus && implementer && cycle.count < cycle.limit && !(await r.activity.exists(task.id, REQUESTED))) {
    // The note goes first so the fix run's context pack carries the instructions.
    await postTaskNote(r, context, task.id, `Visual proof is missing for commit ${error.headSha.slice(0, 12)}: ${describe(error.missing)}. ${implementer.name}, please upload each one to your run as a SCREENSHOT artifact (PNG, JPEG, WebP, or a short MP4/WebM recording up to 5 MB) with ${error.missing.map((stage) => `metadata {"stage":"${stage}"}`).join(" or ")} and the head SHA under review, then request review again.`, now(), newId);
    const assigned = await r.tasks.update(task.id, { status: fixStatus, assigneeId: implementer.id });
    const run = await createFixRun(r, context, assigned, null, now(), newId);
    await r.activity.record({ projectId: project.id, taskId: task.id, actorId: context.actor.userId, action: REQUESTED, metadata: { ...metadata, runId: run.id, agentId: implementer.id } });
    await enqueueTaskStatusWebhook(r, assigned, task.status, context, run.id, newId, now, "FIX");
    return `The task was returned to ${implementer.name} to add it.`;
  }

  await postTaskNote(r, context, task.id, `Visual proof is still missing for commit ${error.headSha.slice(0, 12)}: ${describe(error.missing)}. A human needs to decide how to continue.`, now(), newId);
  if (project.availableStatuses.includes("PENDING_DECISION")) {
    const waiting = await r.tasks.update(task.id, { status: "PENDING_DECISION" });
    await enqueueTaskStatusWebhook(r, waiting, task.status, context, null, newId, now);
  }
  await r.activity.record({ projectId: project.id, taskId: task.id, actorId: context.actor.userId, action: "task.visual_proof_escalated", metadata });
  await r.notifications.notify({ userId: project.ownerId, projectId: project.id, taskId: task.id, type: "VISUAL_PROOF_MISSING", title: "Visual proof is missing", message: `“${task.title}” changes the UI but still needs ${describe(error.missing)}` });
  return "A human needs to decide how to continue.";
}

async function findImplementer(r: RepositorySet, project: ProjectEntity, task: TaskEntity, headSha: string): Promise<UserEntity | null> {
  const gate = await r.gates.findByTask(task.id);
  const candidates = [
    gate?.headSha.toLowerCase() === headSha ? gate.implementationAgentId : null,
    ...(await r.runs.listForTask(task.id)).filter((run) => ["IMPLEMENTATION", "FIX"].includes(run.kind)).map((run) => run.executedById),
    task.assigneeId,
  ];
  for (const id of candidates) {
    const user = id ? await r.users.findById(id) : null;
    if (user?.kind === "AGENT" && await r.memberships.isMember(project.id, user.id)) return user;
  }
  return null;
}
