import type { MergeReadiness, TaskGate } from "@taskforge/contracts";

/** By now the Merge Worker should have acted, even with a long polling interval. */
export const MERGE_WORKER_LATE_MS = 15 * 60_000;

export type MergeGateView = {
  label: string;
  tone: "neutral" | "waiting" | "ready" | "failed" | "done";
  message: string;
  /** What an owner or administrator can do now. */
  action: "AUTHORIZE" | "RETRY" | null;
};

/** Says where a pull request stands on its way to a merge. The API checks every rule again when somebody acts on it. */
export function mergeGateView(gate: TaskGate | null, readiness: MergeReadiness | null, now: number): MergeGateView {
  if (!gate || !readiness) return { label: "No CI results", tone: "neutral", message: "The Merge Worker reports CI results here. If none arrive, check that it is running, can read this repository, and that the target branch has a required check.", action: null };
  const { blockers, failingChecks, pendingChecks } = readiness;
  const failing = failingChecks.length ? `Failing: ${failingChecks.join(", ")}.` : "";
  const pending = pendingChecks.length ? `Waiting for: ${pendingChecks.join(", ")}.` : "";
  const late = (since: string | null) => since !== null && now - Date.parse(since) > MERGE_WORKER_LATE_MS;

  if (gate.mergeStatus === "MERGED") return { label: "Merged", tone: "done", message: "GitHub confirmed the merge.", action: null };
  if (gate.mergeStatus === "MERGING") return { label: "Merging", tone: "waiting", message: late(gate.mergeStartedAt) ? "GitHub has not confirmed the merge yet. Check that the Merge Worker is running." : "Waiting for GitHub to confirm the merge.", action: null };
  if (gate.mergeStatus === "AUTHORIZED") {
    const authorized = { label: "Merge authorized", tone: "waiting" as const, action: null };
    if (blockers.length) return { ...authorized, message: "The merge is on hold until these are resolved:" };
    if (failing || pending) return { ...authorized, message: `The merge starts once the required checks pass. ${[failing, pending].filter(Boolean).join(" ")}` };
    return { ...authorized, message: late(gate.updatedAt) ? "All required checks passed, but the merge has not started. Check that the Merge Worker is running." : "All required checks passed. The Merge Worker merges this commit next." };
  }

  const canAct = !blockers.length && !failingChecks.length;
  if (gate.mergeStatus === "FAILED") return { label: "Merge failed", tone: "failed", message: `${gate.mergeError ?? "The merge did not succeed"}.`.replace(/([.!?])\.$/, "$1"), action: canAct ? "RETRY" : null };
  if (blockers.length) return { label: "Not ready", tone: "neutral", message: [failing, "Before this commit can be merged:"].filter(Boolean).join(" "), action: null };
  if (failing) return { label: "Checks failing", tone: "failed", message: failing, action: null };
  if (pending) return { label: "Checks running", tone: "waiting", message: `${pending} You can authorize now, and the merge starts once they pass.`, action: "AUTHORIZE" };
  return { label: "Ready to merge", tone: "ready", message: "Every rule is met and all required checks passed.", action: "AUTHORIZE" };
}
