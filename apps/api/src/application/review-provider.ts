import type { ProjectReviewPolicy } from "@taskforge/contracts";
import type { AgentRunEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";

export const providerPolicyEnabled = (policy: ProjectReviewPolicy) => (policy.differentProvider ?? "off") !== "off";
export const providerHold = "No independent reviewer with a recorded different provider is available. Choose another reviewer or change the project review policy.";
export const providerFallback = "Review provider fallback. A different provider could not be verified, so an independent agent is reviewing this task.";

export function contributorProviders(runs: AgentRunEntity[]) {
  return runs.flatMap(run => {
    if (!["IMPLEMENTATION", "FIX"].includes(run.kind)) return [];
    // A move can precede the first claim. Actual claims, including missing labels,
    // are retained in executedById or priorContributors on the next claim.
    return [...(run.priorContributors ?? []).map(item => item.provider), ...(run.movedFromProvider != null ? [run.movedFromProvider] : []), ...(run.executedById ? [run.provider] : [])];
  });
}

export function contributed(runs: AgentRunEntity[], id: string) {
  return runs.some(run => ["IMPLEMENTATION", "FIX"].includes(run.kind) &&
    (run.executedById === id || run.movedFromAgentId === id || run.priorContributors?.some(item => item.agentId === id)));
}

export function providerMismatch(authors: (string | null | undefined)[], reviewer?: string | null) {
  if (!authors.length || authors.some(author => !author?.trim()) || !reviewer?.trim()) return "A different provider is required, but the implementation or review provider was not recorded";
  if (authors.some(author => author?.trim().toLowerCase() === reviewer.trim().toLowerCase())) return "A different provider is required. This reviewer uses the implementing agent’s provider";
  return null;
}

/** The latest project run predicts routing only. Approval uses the actual review run. */
export async function chooseReviewer(r: RepositorySet, projectId: string, policy: ProjectReviewPolicy, runs: AgentRunEntity[], candidates: string[], explicitId?: string) {
  const changes = runs.filter(run => run.kind === "IMPLEMENTATION" || run.kind === "FIX");
  const authors = contributorProviders(changes);
  const independent = candidates.filter(id => !contributed(changes, id)
    && (!policy.allowedReviewerAgentIds.length || policy.allowedReviewerAgentIds.includes(id)));
  for (const id of independent) {
    const provider = await r.runs.latestProvider(projectId, id);
    const firstUse = id === explicitId && !provider?.trim() && authors.length && authors.every(label => label?.trim());
    if (firstUse || !providerMismatch(authors, provider)) return { id, fallback: false };
  }
  if (policy.differentProvider === "prefer" && authors.length && independent[0]) return { id: independent[0], fallback: true };
  return null;
}
