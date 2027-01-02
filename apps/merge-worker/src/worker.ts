import { randomUUID } from "node:crypto";
import { parseDeliveryMonitorPullRequestUrl, type Task, type TaskGate } from "@taskforge/contracts";
import type { GithubClient } from "./github.js";

export class WorkPaused extends Error {}

export type MergeTask = { id: string; pullRequestUrl: string };
/** Cancelled tasks never merge; the API enforces the same rule if one is cancelled during a sweep. */
export const needsSync = (task: { pullRequestUrl: string | null; pullRequestState: string | null; status: string }) =>
  Boolean(task.pullRequestUrl) && !["MERGED", "CLOSED"].includes(task.pullRequestState ?? "") && task.status !== "CANCELLED";
export type TaskforgeRequest = (path: string, method?: string, body?: unknown) => Promise<any>;

export function ordered(tasks: Task[]) {
  const rank = ["URGENT", "HIGH", "MEDIUM", "LOW"];
  return tasks.sort((a, b) => Number(a.dependencies.some(d => d.isBlocking)) - Number(b.dependencies.some(d => d.isBlocking))
    || rank.indexOf(a.priority) - rank.indexOf(b.priority)
    || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

type Sweep = Map<string, { count: number; busy: boolean }>;

/** One task at a time. GitHub's expected SHA makes retries safe across worker restarts. */
export async function syncTask(task: MergeTask, github: Pick<GithubClient, "pullRequest" | "evidence" | "merge" | "feedback" | "target" | "verifiedUpdate" | "enqueue" | "update"> & Partial<Pick<GithubClient, "diff">>, api: TaskforgeRequest, sweep: Sweep = new Map(), blocked = false) {
  const path = `/api/tasks/${task.id}/gate`;
  const initial = await api(path);
  if (initial.workPaused) return;
  let gate: TaskGate | null = initial.gate;
  let failure = "GITHUB_ERROR";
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
    const pending = gate?.delivery?.queue?.updateTarget;
    const previous = gate?.headSha;
    const verifiedUpdate = pending && previous && previous !== pr.head.sha && gate?.mergedHeadSha === previous
      && gate.delivery?.baseRef === pr.base.ref && gate.delivery.pullRequestUrl === task.pullRequestUrl
      && await github.verifiedUpdate(task.pullRequestUrl, pr.head.sha, previous, pending)
      ? { previous, target: pending } : undefined;
    const diff = initial.requiresDiff ? await github.diff!(task.pullRequestUrl, pr) : undefined;
    const feedback = await github.feedback(task.pullRequestUrl, pr.head.sha);
    // Every report for this head carries the diff: TaskForge revokes approval when a required diff is missing.
    const snapshot = { ...evidence, ...(diff && { diff }) };
    const recorded = await api(path, "PUT", { ...snapshot, feedback, ...(verifiedUpdate && { verifiedUpdate }) });
    // The evidence endpoint also records a task update for a mismatched base.
    if (recorded.gate?.targetBase !== binding.baseRef) return;
    gate = recorded.gate;
    if (!gate || gate.mergedHeadSha !== pr.head.sha || gate.delivery?.status === "FAILED" || gate.delivery?.status === "MERGED") return;
    if (feedback.length && recorded.gate.feedbackHandled !== true) return;
    const repo = parseDeliveryMonitorPullRequestUrl(task.pullRequestUrl)!;
    const key = [repo.owner.toLowerCase(), repo.repository.toLowerCase(), binding.baseRef].join("/");
    const lane = sweep.get(key) ?? { count: 0, busy: false };
    sweep.set(key, lane);
    const position = ++lane.count;
    const prior = gate.delivery?.queue;
    const report = async (reason: string, updateTarget?: string, submitted = prior?.submitted) => {
      const checksSince = reason === "checks" ? prior?.checksSince ?? Date.now() : undefined;
      const queue = { position, reason, updateTarget, submitted, checksSince };
      if (JSON.stringify(queue) !== JSON.stringify(gate?.delivery?.queue)) await api(path, "PUT", { ...snapshot, queue });
    };
    if (evidence.mergeConflict || evidence.checks.some(check => check.status === "FAIL")) {
      await report("repair");
      return;
    }
    if (blocked || lane.busy) {
      await report(blocked ? "dependencies" : "earlier merges", verifiedUpdate ? undefined : pending);
      return;
    }
    if (evidence.checks.some(check => check.status !== "PASS")) {
      const limit = Number(process.env.MERGE_WORKER_CHECK_TIMEOUT_MINUTES ?? 120);
      if (prior?.checksSince !== undefined && Date.now() - prior.checksSince >= limit * 60_000) {
        failure = "CHECKS_NOT_PASSING";
        throw new Error("Required checks timed out");
      }
      await report("checks", verifiedUpdate ? undefined : pending);
      lane.busy = true;
      return;
    }
    const lease = { ...binding, holder: randomUUID() };
    const started = performance.now();
    if (!(await api(`${path}/lease`, "POST", { ...lease, release: false })).acquired) {
      lane.busy = true;
      await report("earlier merges", verifiedUpdate ? undefined : pending);
      return;
    }
    try {
      // Collecting evidence takes several requests, so re-read the PR identity. GitHub also atomically enforces sha.
      const current = await github.pullRequest(task.pullRequestUrl);
      if (current.head.sha !== binding.headSha || current.base.ref !== binding.baseRef || current.state !== "open" || current.draft) {
        await api(path, "PUT", await github.evidence(task.pullRequestUrl, current));
        return;
      }
      // Other merges move the target. Verify the diff again next sweep instead of revoking approval.
      if (diff && current.base.sha !== pr.base.sha) return;
      const target = await github.target(task.pullRequestUrl, current);
      if (target.queued) {
        await report("GitHub queue", undefined, true);
        lane.busy = true;
        return;
      }
      if (prior?.submitted) throw new Error("GitHub queue entry removed");
      const update = !target.native && !target.current;
      if (!target.native) await report(update ? "target update" : "merge", update ? target.sha : undefined);
      if (!update && !target.native) {
        // The REST merge endpoint guards the head only. Strict checks close the final base race.
        if (!evidence.strict) throw new Error("Strict branch protection required");
        const latest = await github.target(task.pullRequestUrl, current);
        if (latest.sha !== target.sha || !latest.current || latest.native) return;
      }
      // Persist intent before submission so a crash cannot cause automatic resubmission.
      if (target.native) await report("GitHub queue", undefined, true);
      // Revalidate authorization after all GitHub reads.
      await api(`${path}/execute`, "POST", binding);
      if (performance.now() - started > 180_000) return;
      if (target.native) {
        await github.enqueue(current);
        lane.busy = true;
        return;
      }
      if (update) {
        try {
          await github.update(task.pullRequestUrl, binding.headSha);
          lane.busy = true;
        } catch {
          const refreshed = await github.pullRequest(task.pullRequestUrl);
          // A timed-out request may already have succeeded. Verify the new head next sweep.
          if (refreshed.base.ref === binding.baseRef && refreshed.head.sha !== binding.headSha) {
            lane.busy = true;
            return;
          }
          if (refreshed.base.ref === binding.baseRef && refreshed.mergeable_state === "dirty") {
            await api(path, "PUT", { ...snapshot, mergeConflict: true, queue: { position, reason: "repair" } });
          }
          throw new Error("Target update failed");
        }
        return;
      }
      await github.merge(task.pullRequestUrl, binding.headSha);
      await api(`${path}/result`, "POST", { ...binding, status: "MERGED" });
    } finally {
      await api(`${path}/lease`, "POST", { ...lease, release: true }).catch(() => undefined);
    }
  } catch (error) {
    // A pause after the initial snapshot leaves the human authorization in the queue.
    if (error instanceof WorkPaused) return;
    // Report against the binding the human authorized: GitHub may have failed before returning the PR.
    // TaskForge rejects it if the head, PR, target or authorization changed since. A recorded failure is not repeated.
    if (gate?.delivery?.status === "WAITING" && gate.mergedHeadSha === gate.headSha && gate.delivery.pullRequestUrl === task.pullRequestUrl) {
      // Store a fixed category; never persist GitHub bodies, headers, or credentials.
      const { pullRequestUrl, baseRef } = gate.delivery;
      await api(`${path}/result`, "POST", { headSha: gate.headSha, pullRequestUrl, baseRef, status: "FAILED", error: failure }).catch(() => undefined);
    }
    throw new Error("Merge synchronization failed; inspect permissions, required checks and gate status");
  }
}
