import { TimerReset, Wrench } from "lucide-react";
import { MAX_PROVIDER_WAITS, MAX_REPAIRS, type User } from "@taskforge/contracts";
import type { AgentRun } from "../../../../lib/api";
import { formatNextAttempt, waitsForRepair } from "../../../../lib/runObservability";
import styles from "./RecoveryNotice.module.css";

/** Why the newest run waits, moved, or repairs something, and when it continues. */
export function RecoveryNotice({ run, members, observedAt, busy, canControl, onRetryNow }: { run: AgentRun | undefined; members: User[]; observedAt: number; busy: boolean; canControl: boolean; onRetryNow: (run: AgentRun) => void }) {
  if (!run || run.controlState !== "ACTIVE" || !["PENDING", "RUNNING"].includes(run.status)) return null;
  const waits = run.status === "PENDING" && Boolean(run.retryAt);
  const scheduled = waitsForRepair(run);
  if (!waits && !run.repairKind && !run.movedFromAgentId) return null;
  const labels = {
    REVIEW: ["Review fixes scheduled", "Addressing review comments"],
    CONFLICT: ["Merge conflict repair scheduled", "Repairing merge conflicts"],
    CHECKS: ["Failed checks repair scheduled", "Repairing failed checks"],
  };
  const nameOf = (id: string | null | undefined, fallback: string) => members.find((member) => member.id === id)?.name ?? fallback;
  const agent = nameOf(run.assignedAgentId, "The agent");
  return (
    <div className={styles.root} role="note" aria-label="Automatic recovery">
      {waits ? <TimerReset aria-hidden="true" /> : <Wrench aria-hidden="true" />}
      <div>
        <strong>{scheduled && run.repairKind ? labels[run.repairKind][0] : waits ? "Waiting for a provider limit" : run.repairKind ? labels[run.repairKind][1] : `Moved to ${agent}`}</strong>
        {waits && <p>{agent} {scheduled ? "starts" : "continues"} by itself {formatNextAttempt(run.retryAt!, observedAt)}.{run.retryCount ? ` Wait ${run.retryCount} of ${MAX_PROVIDER_WAITS}.` : ""}</p>}
        {waits && run.retryReason && <p>{run.retryReason}</p>}
        {run.movedFromAgentId && <p>{nameOf(run.movedFromAgentId, "The previous agent")} met a provider limit, so {agent} took over.{!waits && run.retryReason ? ` ${run.retryReason}` : ""}</p>}
        {run.repairKind && <p>{waits && !scheduled ? "Repair needed: " : ""}{run.repairReason} After {MAX_REPAIRS[run.repairKind]} {MAX_REPAIRS[run.repairKind] === 1 ? "repair" : "repairs"} in a row, a person has to look at it.</p>}
        {waits && canControl && <button type="button" className="button button-secondary" disabled={busy} onClick={() => onRetryNow(run)}>{busy ? "Starting…" : scheduled ? "Start now" : "Retry now"}</button>}
      </div>
    </div>
  );
}
