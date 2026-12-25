import { CirclePause, Workflow } from "lucide-react";
import type { ManagementHold } from "@taskforge/contracts";
import { HoldActions, RunLimitDetails } from "../../../HoldActions";
import styles from "./ManagementNotice.module.css";

export function ManagementNotice({ taskId, taskKey, hold, canDecide, onChanged }: { taskId: string; taskKey: string; hold: ManagementHold | null; canDecide: boolean; onChanged?: () => void }) {
  if (!hold) return <div className={styles.root} role="note"><Workflow aria-hidden="true" /><span>One Above All is managing this task. Changing its status or assignee can interrupt the work.</span></div>;
  const waits = hold.kind === "AGENT_WAIT";
  const refresh = () => onChanged?.();
  return (
    <div className={`${styles.root} ${styles.held}`} role="note">
      <CirclePause aria-hidden="true" />
      <div>
        <strong>{hold.stoppedAt ? canDecide ? "You stopped here. One Above All will not continue this task." : "The project owner stopped here." : waits ? "One Above All is waiting for an agent" : hold.kind === "RUN_LIMIT" ? "One Above All needs more agent runs" : "One Above All stopped working on this task"}</strong>
        <p>{hold.reason}</p>
        {hold.request && <RunLimitDetails request={hold.request} />}
        {!waits && (canDecide ? <HoldActions taskId={taskId} taskKey={taskKey} runLimitHoldId={hold.kind === "RUN_LIMIT" ? hold.id : undefined} stopped={Boolean(hold.stoppedAt)} onDone={refresh} onFailed={refresh} /> : <p>Only the project owner or an administrator can answer.</p>)}
      </div>
    </div>
  );
}
