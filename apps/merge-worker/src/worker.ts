import type { TaskGate } from "@taskforge/contracts";
import type { GithubClient } from "./github.js";

export type MergeTask = { id: string; pullRequestUrl: string };
export type TaskforgeRequest = (path: string, method?: string, body?: unknown) => Promise<any>;

/** One task at a time. GitHub's expected SHA makes retries safe across worker restarts. */
export async function syncTask(task: MergeTask, github: Pick<GithubClient, "pullRequest" | "evidence" | "merge">, api: TaskforgeRequest) {
  const path = `/api/tasks/${task.id}/gate`;
  let gate: TaskGate | null = (await api(path)).gate;
  let binding: { headSha: string; pullRequestUrl: string; baseRef: string } | null = null;
  try {
    const pr = await github.pullRequest(task.pullRequestUrl);
    binding = { headSha: pr.head.sha, pullRequestUrl: task.pullRequestUrl, baseRef: pr.base.ref };
    if (pr.merged) {
      // Recovers a successful GitHub merge whose TaskForge callback was interrupted.
      if (gate?.mergedHeadSha === pr.head.sha && gate.delivery?.status !== "MERGED") await api(`${path}/result`, "POST", { ...binding, status: "MERGED" });
      return;
    }
    if (pr.state !== "open" || pr.draft) return;
    const evidence = await github.evidence(task.pullRequestUrl, pr);
    gate = (await api(path, "PUT", evidence)).gate;
    if (!gate || gate.mergedHeadSha !== pr.head.sha || gate.delivery?.status === "FAILED" || gate.delivery?.status === "MERGED") return;
    if (evidence.checks.some((check) => check.status !== "PASS")) return;
    await api(`${path}/execute`, "POST", binding);
    // Re-read PR identity immediately before the write. GitHub also atomically enforces sha.
    const current = await github.pullRequest(task.pullRequestUrl);
    if (current.head.sha !== binding.headSha || current.base.ref !== binding.baseRef || current.state !== "open" || current.draft) {
      await api(path, "PUT", await github.evidence(task.pullRequestUrl, current));
      return;
    }
    await github.merge(task.pullRequestUrl, binding.headSha);
    await api(`${path}/result`, "POST", { ...binding, status: "MERGED" });
  } catch {
    if (binding && gate?.mergedHeadSha === binding.headSha) {
      // Store a fixed category; never persist GitHub bodies, headers, or credentials.
      await api(`${path}/result`, "POST", { ...binding, status: "FAILED", error: "GITHUB_ERROR" }).catch(() => undefined);
    }
    throw new Error("Merge synchronization failed; inspect permissions, required checks and gate status");
  }
}
