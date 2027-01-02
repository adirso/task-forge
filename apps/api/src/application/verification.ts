import { createHash } from "node:crypto";
import { DEFAULT_AGENT_WORKFLOW } from "@taskforge/contracts";
import type { ProjectEntity, TaskEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";
import { ValidationError } from "./errors.js";

export const runnerTool = "verified by runner";

export function verificationPolicy(projectId: string) {
  const settings = JSON.parse(process.env.TASKFORGE_VERIFICATION ?? "{}");
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new ValidationError("Invalid verification settings");
  if (!Object.hasOwn(settings, projectId)) return;
  const commands: unknown = settings[projectId];
  if (!Array.isArray(commands) || !commands.length || commands.some(c => typeof c !== "string" || !c.trim())) {
    throw new ValidationError("Invalid project verification commands");
  }
  return { commands: commands as string[], digest: createHash("sha256").update(JSON.stringify(commands)).digest("hex") };
}

export async function verdict(r: RepositorySet, runId: string, head: string, digest: string) {
  const evidence = (await r.artifacts.listForRun(runId)).filter(a =>
    a.headSha === head && a.type === "TOOL_OUTCOME" && "runnerPolicy" in a.metadata && a.metadata.runnerPolicy === digest);
  if (evidence.some(a => "status" in a.metadata && a.metadata.status === "FAIL")) return "FAIL";
  return evidence.some(a => "status" in a.metadata && a.metadata.status === "PASS") ? "PASS" : null;
}

export async function requireVerification(r: RepositorySet, task: TaskEntity, project: ProjectEntity, head?: string, runId?: string, review = false) {
  const policy = verificationPolicy(task.projectId);
  if (!policy) return;
  const flow = project.agentWorkflow ?? DEFAULT_AGENT_WORKFLOW;
  if (!review && !head && ![flow.reviewHandoff, flow.reviewStart, flow.reReview, flow.approved].includes(task.status)) return;
  const published = await r.handoffs.latestPublished(task.id);
  const gate = await r.gates.findByTask(task.id);
  if (!published?.headSha || (head && published.headSha !== head) || (runId && runId !== published.runId)
    || (gate && gate.headSha !== published.headSha && gate.updatedAt >= published.updatedAt)
    || published.branch !== task.branch || published.pullRequestUrl !== task.pullRequestUrl
    || await verdict(r, published.runId, published.headSha, policy.digest) !== "PASS") {
    throw new ValidationError("Review and approval require passing runner verification for the current published commit");
  }
}
