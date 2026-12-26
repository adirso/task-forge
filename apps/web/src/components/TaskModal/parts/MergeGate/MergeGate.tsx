import { useCallback, useEffect, useRef, useState } from "react";
import type { MergeReadiness, Task, TaskGate, User } from "@taskforge/contracts";
import { CircleCheck, CircleDashed, CircleX, GitMerge } from "lucide-react";
import { api } from "../../../../lib/api";
import { mergeGateView } from "../../../../lib/mergeGate";
import styles from "./MergeGate.module.css";

const REFRESH_MS = 5000;
const CHECK = {
  PASS: { label: "Passed", icon: <CircleCheck className={styles.pass} aria-hidden="true" /> },
  FAIL: { label: "Failed", icon: <CircleX className={styles.fail} aria-hidden="true" /> },
  PENDING: { label: "Pending", icon: <CircleDashed className={styles.pending} aria-hidden="true" /> },
};

/** Shows what a merge still needs, and lets an owner or administrator authorize the current commit. */
export function MergeGate({ task, taskKey, members, canAuthorize, onMerged }: { task: Task; taskKey: string; members: User[]; canAuthorize: boolean; onMerged: () => void }) {
  const [state, setState] = useState<{ gate: TaskGate | null; readiness: MergeReadiness | null } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  // An answer to an older request must not replace a newer one.
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    try {
      const result = await api.taskGate(task.id);
      if (request === latest.current) { setState(result); setUnavailable(false); }
    } catch { if (request === latest.current) setUnavailable(true); }
  }, [task.id]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    return () => { latest.current += 1; window.clearInterval(timer); };
  }, [refresh]);

  const merged = state?.gate?.mergeStatus === "MERGED";
  const reportMerged = useRef(onMerged);
  reportMerged.current = onMerged;
  useEffect(() => { if (merged) reportMerged.current(); }, [merged]);

  const gate = state?.gate ?? null;
  const readiness = state?.readiness ?? null;
  // Pull requests that ended before the gate knew them have nothing to show here.
  if (!gate && (task.pullRequestState === "MERGED" || task.pullRequestState === "CLOSED")) return null;
  const view = state && mergeGateView(gate, readiness, Date.now());
  const name = (id: string | null) => members.find((member) => member.id === id)?.name ?? "Someone";

  async function authorize({ headSha, baseRef }: TaskGate) {
    if (!window.confirm(`Merge commit ${headSha.slice(0, 12)} of ${taskKey}${baseRef ? ` into ${baseRef}` : ""} once its required checks pass?`)) return;
    setSending(true); setError("");
    try { await api.authorizeMerge(task.id, headSha); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not authorize the merge"); }
    await refresh();
    setSending(false);
  }

  return (
    <section className={styles.root} aria-label="Merge">
      <div className="section-heading">
        <span><GitMerge /> Merge</span>
        {view && <b className={`${styles.status} ${styles[view.tone]}`} role="status">{view.label}</b>}
      </div>
      {!view && <p>{unavailable ? "Could not load the merge status." : "Loading…"}</p>}
      {view && <>
        <p>{view.message}</p>
        {readiness && gate?.mergeStatus !== "MERGED" && readiness.blockers.length > 0 && <ul className={styles.blockers}>{readiness.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}</ul>}
      </>}
      {gate && readiness && (
        <dl className={styles.facts}>
          <dt>Commit</dt><dd><code title={gate.headSha}>{gate.headSha.slice(0, 12)}</code>{gate.baseRef && <> into <code>{gate.baseRef}</code></>}</dd>
          <dt>Agent approvals</dt><dd>{readiness.approvalCount} of {readiness.requiredApprovalCount}{gate.approvals.length > 0 && ` (${gate.approvals.map((approval) => name(approval.reviewerId)).join(", ")})`}</dd>
          {gate.mergeStatus && <><dt>Authorized by</dt><dd>{name(gate.mergedById)}{gate.mergedAt && `, ${new Date(gate.mergedAt).toLocaleString()}`}</dd></>}
          <dt>Required checks</dt>
          <dd>
            <ul className={styles.checks}>
              {gate.requiredChecks.map((required) => {
                const check = gate.checks.find((candidate) => candidate.name === required);
                const { label, icon } = CHECK[check?.status ?? "PENDING"];
                return <li key={required}>{icon}{check?.detailsUrl ? <a href={check.detailsUrl} target="_blank" rel="noreferrer">{required}</a> : <span>{required}</span>}<small>{label}</small></li>;
              })}
            </ul>
          </dd>
        </dl>
      )}
      {error && <div className={styles.error} role="alert">{error}</div>}
      {state && unavailable && <p role="alert">Could not refresh the merge status. It may be out of date.</p>}
      {gate && view?.action && (canAuthorize
        ? <button type="button" className="button button-primary" disabled={sending || unavailable} onClick={() => void authorize(gate)}><GitMerge /> {sending ? "Authorizing…" : view.action === "RETRY" ? "Retry merge" : "Authorize merge"}</button>
        : <p>Only the project owner or an administrator can authorize the merge.</p>)}
    </section>
  );
}
