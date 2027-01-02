import type { TaskGate } from "@taskforge/contracts";
import type { GithubClient } from "./github.js";

export type MergeTask = { id: string; pullRequestUrl: string };
/** Cancelled tasks never merge; the API enforces the same rule if one is cancelled during a sweep. */
export const needsSync = (task: { pullRequestUrl: string | null; pullRequestState: string | null; status: string }) =>
  Boolean(task.pullRequestUrl) && !["MERGED", "CLOSED"].includes(task.pullRequestState ?? "") && task.status !== "CANCELLED";
export type TaskforgeRequest = (path: string, method?: string, body?: unknown) => Promise<any>;

/** One task at a time. GitHub's expected SHA makes retries safe across worker restarts. */
export async function syncTask(task: MergeTask, github: Pick<GithubClient, "pullRequest" | "evidence" | "merge" | "feedback"> & Partial<Pick<GithubClient, "diff">>, api: TaskforgeRequest) {
  const path = `/api/tasks/${task.id}/gate`;
  const initial = await api(path);
  let gate: TaskGate | null = initial.gate;
  try {
    const pr = await github.pullRequest(task.pullRequestUrl);
    const binding = { headSha: pr.head.sha, pullRequestUrl: task.pullRequestUrl, baseRef: pr.base.ref };
    if (pr.merged) {
      // Recovers a successful GitHub merge whose TaskForge callback was interrupted.
      if (gate?.mergedHeadSha === pr.head.sha && gate.delivery?.status !== "MERGED") await api(`${path}/result`, "POST", { ...binding, status: "MERGED" });
      return;
    }
    if (pr.state !== "open" || pr.draft) return;
    const evidence = await github.evidence(task.pullRequestUrl, pr);
    const diff = initial.requiresDiff ? await github.diff!(task.pullRequestUrl, pr) : undefined;
    const feedback = await github.feedback(task.pullRequestUrl, pr.head.sha);
    const recorded = await api(path, "PUT", { ...evidence, feedback, ...(diff && { diff }) });
    // The evidence endpoint also records a task update for a mismatched base.
    if (recorded.gate?.targetBase !== binding.baseRef) return;
    gate = recorded.gate;
    if (!gate || gate.mergedHeadSha !== pr.head.sha || gate.delivery?.status === "FAILED" || gate.delivery?.status === "MERGED") return;
    if (feedback.length && recorded.gate.feedbackHandled !== true) return;
    if (evidence.mergeConflict || evidence.checks.some((check) => check.status !== "PASS")) return;
    // Collecting evidence takes several requests, so re-read the PR identity. GitHub also atomically enforces sha.
    const current = await github.pullRequest(task.pullRequestUrl);
    if (current.head.sha !== binding.headSha || (diff && current.base.sha !== pr.base.sha) || current.base.ref !== binding.baseRef || current.state !== "open" || current.draft) {
      await api(path, "PUT", await github.evidence(task.pullRequestUrl, current));
      return;
    }
    // Keep this the last step before the write: a cancellation or revoked approval during any GitHub read must stop the merge.
    await api(`${path}/execute`, "POST", binding);
    await github.merge(task.pullRequestUrl, binding.headSha);
    await api(`${path}/result`, "POST", { ...binding, status: "MERGED" });
  } catch {
    // Report against the binding the human authorized: GitHub may have failed before returning the PR.
    // TaskForge rejects it if the head, PR, target or authorization changed since. A recorded failure is not repeated.
    if (gate?.delivery?.status === "WAITING" && gate.mergedHeadSha === gate.headSha && gate.delivery.pullRequestUrl === task.pullRequestUrl) {
      // Store a fixed category; never persist GitHub bodies, headers, or credentials.
      const { pullRequestUrl, baseRef } = gate.delivery;
      await api(`${path}/result`, "POST", { headSha: gate.headSha, pullRequestUrl, baseRef, status: "FAILED", error: "GITHUB_ERROR" }).catch(() => undefined);
    }
    throw new Error("Merge synchronization failed; inspect permissions, required checks and gate status");
  }
}
