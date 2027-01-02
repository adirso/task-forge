import type { TaskGate } from "@taskforge/contracts";

export function mergeStatus(gate: TaskGate, merged: boolean, cancelled: boolean, bound: boolean) {
  if (merged) return "Merged — confirmed by GitHub.";
  if (cancelled) return "Task cancelled. This commit will not be merged. Reopen the task to authorize a merge again.";
  if (gate.delivery?.status === "FAILED") return "Merge failed. Retry after resolving the error.";
  if (!bound || gate.mergedHeadSha !== gate.headSha) return "Awaiting human merge authorization.";
  const queue = gate.delivery?.queue;
  return queue
    ? `Merge queue #${queue.position}. Waiting for ${queue.reason}.`
    : "Merge authorized. Waiting for required checks and GitHub confirmation.";
}
