import type { ProjectReviewPolicy } from "@taskforge/contracts";
import type { AgentRunEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";

export const providerPolicyEnabled = (policy: ProjectReviewPolicy) => (policy.differentProvider ?? "off") !== "off";
export const providerHold = "No independent reviewer with a recorded different provider is available. Choose another reviewer or change the project review policy.";
export const providerFallback = "Review provider fallback. A different provider could not be verified, so an independent agent is reviewing this task.";

export function providerMismatch(author?: string | null, reviewer?: string | null) {
  if (!author?.trim() || !reviewer?.trim()) return "A different provider is required, but the implementation or review provider was not recorded";
  if (author.trim().toLowerCase() === reviewer.trim().toLowerCase()) return "A different provider is required. This reviewer uses the implementing agent’s provider";
  return null;
}

/** The latest project run predicts routing only. Approval uses the actual review run. */
export async function chooseReviewer(r: RepositorySet, projectId: string, policy: ProjectReviewPolicy, runs: AgentRunEntity[], candidates: string[]) {
  const changes = runs.filter(run => run.kind === "IMPLEMENTATION" || run.kind === "FIX");
  const author = changes.find(run => run.executedById);
  const independent = candidates.filter(id => !changes.some(run => run.executedById === id || run.movedFromAgentId === id)
    && (!policy.allowedReviewerAgentIds.length || policy.allowedReviewerAgentIds.includes(id)));
  for (const id of independent) {
    if (!providerMismatch(author?.provider, await r.runs.latestProvider(projectId, id))) return { id, fallback: false };
  }
  if (policy.differentProvider === "prefer" && author && independent[0]) return { id: independent[0], fallback: true };
  return null;
}
