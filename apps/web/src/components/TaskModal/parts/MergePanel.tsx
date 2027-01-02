import { useEffect, useState } from "react";
import type { Project, Task, TaskGate, User } from "@taskforge/contracts";
import { api } from "../../../lib/api";
import styles from "./MergePanel.module.css";

export function MergePanel({ task, project, currentUser }: { task: Task; project: Project; currentUser: User }) {
  const [gate, setGate] = useState<TaskGate | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try { const result = await api.taskGate(task.id); if (active) { setGate(result.gate); setError(""); } }
      catch (err) { if (active) setError(err instanceof Error ? err.message : "Could not load merge status"); }
      finally { if (active) setLoading(false); }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [task.id]);
  const human = currentUser.kind === "HUMAN" && (currentUser.role === "ADMIN" || currentUser.id === project.ownerId);
  const riskBlocked = Boolean(gate?.risk?.blocked || gate?.risk?.humanPending);
  const approved = !riskBlocked && gate?.approvedHeadSha === gate?.headSha && Boolean(gate?.approvedHeadSha);
  const bound = gate?.delivery?.pullRequestUrl === task.pullRequestUrl && Boolean(gate?.delivery);
  const merged = gate?.delivery?.status === "MERGED" || task.pullRequestState === "MERGED";
  const cancelled = task.status === "CANCELLED";
  async function act(action: "approve" | "authorize") {
    if (!gate || busy) return;
    const headSha = gate.headSha;
    setBusy(true); setError("");
    try {
      const result = action === "approve" ? await api.approveGate(task.id, headSha) : await api.authorizeMerge(task.id, headSha);
      setGate(gate.risk ? (await api.taskGate(task.id)).gate : result.gate);
    }
    catch (err) { setError(err instanceof Error ? err.message : "Could not authorize merge"); }
    finally { setBusy(false); }
  }
  return <section className={styles.panel} aria-label="Merge gate">
    <h3>Merge approval</h3>
    {loading ? <p>Loading merge status…</p> : !gate ? <p>Waiting for the Merge Worker to report required CI checks.</p> : <>
      <p>Commit <code title={gate.headSha}>{gate.headSha.slice(0, 12)}</code>{gate.delivery && <> → <strong>{gate.delivery.baseRef}</strong></>}</p>
      <ul className={styles.checks}>{gate.requiredChecks.map((name) => <li key={name}><span>{name}</span><strong>{gate.checks.find((c) => c.name === name && c.headSha === gate.headSha)?.status ?? "PENDING"}</strong></li>)}</ul>
      {gate.risk && <>
        {gate.risk.blocked && <p role="alert">{gate.risk.blocked}</p>}
        {gate.risk.matched.length > 0 && <p>Protected files • {gate.risk.matched.join(", ")}</p>}
        {gate.risk.named.map(id => <p key={id}>Required reviewer • {project.members?.find(m => m.id === id)?.name ?? id}</p>)}
        {gate.risk.humanPending && <p>Protected paths require human approval. {human && !merged && !cancelled && <button type="button" disabled={busy || !bound || !!gate.risk.blocked} onClick={() => act("approve")}>Approve protected files</button>}</p>}
      </>}
      <p>Agent review: {gate.approvals.length} approval(s), {gate.risk?.required ?? project.reviewPolicy.requiredReviewerCount} required. {approved ? "Review approved." : "Eligible agent review required."}</p>
      {project.reviewPolicy.requireIndependentReview && <p>Independent review is required. The implementing agent cannot approve this commit.</p>}
      <p role="status">{merged ? "Merged — confirmed by GitHub." : cancelled ? "Task cancelled. This commit will not be merged. Reopen the task to authorize a merge again." : gate.delivery?.status === "FAILED" ? "Merge failed. Retry after resolving the error." : gate.mergedHeadSha === gate.headSha ? "Merge authorized. Waiting for required checks and GitHub confirmation." : "Awaiting human merge authorization."}</p>
      {gate.repair?.latest?.status === "STOPPED" && !merged && !cancelled && <p role="alert"><strong>Automatic repair stopped.</strong> {gate.repair.latest.reason}</p>}
      {gate.delivery?.error && !cancelled && <p role="alert">{gate.delivery.error}</p>}
      {!bound && !merged && !cancelled && <p>Waiting for current pull request and target branch evidence.</p>}
      {human && !merged && !cancelled && <button type="button" disabled={busy || !approved || !bound} onClick={() => void act("authorize")}>{busy ? "Authorizing…" : gate.delivery?.status === "FAILED" ? "Retry merge" : "Authorize merge"}</button>}
      {currentUser.kind === "AGENT" && !approved && !merged && <button type="button" disabled={busy || !bound || riskBlocked} onClick={() => void act("approve")}>Approve reviewed commit</button>}
      {human && !merged && !cancelled && <p>Authorization applies to this commit and target branch. A new commit requires fresh review and authorization.</p>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
