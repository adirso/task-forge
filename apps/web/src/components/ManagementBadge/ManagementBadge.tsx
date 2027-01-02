import { useEffect, useRef, useState } from "react";
import { Workflow } from "lucide-react";
import type { ManagementStatus, ProjectManagementPolicy, User } from "@taskforge/contracts";
import { MANAGEMENT_STATE_LABELS } from "../../lib/management";
import { formatAge } from "../../lib/runObservability";
import styles from "./ManagementBadge.module.css";

const TONES: Record<ManagementStatus["state"], string | undefined> = { RUNNING: styles.running, NEEDS_ATTENTION: styles.attention, NOT_CONNECTED: styles.offline };

export function ManagementBadge({ policy, status, members }: { policy: ProjectManagementPolicy; status: ManagementStatus | null; members: User[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("mousedown", onPointer); window.removeEventListener("keydown", onKey); };
  }, [open]);

  const name = (id: string) => members.find((member) => member.id === id)?.name ?? "Unknown agent";
  const waiting = status?.holds.filter(({ hold }) => !hold.stoppedAt).length ?? 0;
  return (
    <div className={styles.root} ref={root}>
      <button type="button" className={`${styles.badge} ${status ? TONES[status.state] ?? "" : ""}`} aria-expanded={open} onClick={() => setOpen((shown) => !shown)}>
        <Workflow aria-hidden="true" /><span>Managed by One Above All</span><strong>{status ? MANAGEMENT_STATE_LABELS[status.state] : "Checking…"}</strong>
      </button>
      {open && <div className={styles.details} role="group" aria-label="One Above All details">
        <dl>
          <dt>Implementer</dt><dd>{name(policy.implementerAgentId)}</dd>
          <dt>Reviewer</dt><dd>{name(policy.reviewerAgentId)}</dd>
          {status && <>
            <dt>Active phase</dt><dd>{status.activePhase ? `Phase ${status.activePhase.number}` : "None, so nothing will start"}</dd>
            {waiting > 0 && <><dt>Waiting for you</dt><dd>{waiting} {waiting === 1 ? "task" : "tasks"}</dd></>}
            <dt>Last contact</dt><dd>{status.lastSeenAt ? `${formatAge(Math.max(0, Date.parse(status.serverTime) - Date.parse(status.lastSeenAt)))} ago` : "Never"}</dd>
          </>}
        </dl>
        <div className={styles.hint}>{status?.state === "NOT_CONNECTED" ? "Nothing is handed over until the One Above All service runs again." : "It runs the active phase. Changing a task's status or assignee there can interrupt the work."}</div>
      </div>}
    </div>
  );
}
