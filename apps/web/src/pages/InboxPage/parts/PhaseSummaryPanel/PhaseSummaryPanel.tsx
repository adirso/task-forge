import { useId, useState } from "react";
import type { PhaseSummary } from "@taskforge/contracts";
import { TriangleAlert } from "lucide-react";
import { plural } from "../../../../lib/agentUsage";
import { api, ApiError } from "../../../../lib/api";
import { projectPhasesHref } from "../../../../lib/dashboardNav";
import { phaseFigures } from "../../../../lib/phaseSummary";
import styles from "./PhaseSummaryPanel.module.css";

/** What a finished phase delivered, and the owner's choice to start the next one. */
export function PhaseSummaryPanel({ projectKey, phase, onStarted, onFailed }: {
  projectKey: string;
  phase: PhaseSummary;
  onStarted: () => void;
  /** Someone else may have started a phase already. */
  onFailed: () => void;
}) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const warningId = useId();
  const { nextPhase, managed } = phase;

  async function start() {
    if (!nextPhase) return;
    setStarting(true); setError("");
    try {
      await api.updatePhase(nextPhase.id, { isActive: true, afterPhaseId: phase.id });
      onStarted();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : "Could not start the next phase");
      onFailed();
    } finally { setStarting(false); }
  }

  return (
    <>
      <dl className={styles.figures}>
        {phaseFigures(phase).map(({ label, value, note }) => <div key={label}><dt>{label}</dt><dd>{value}{note && <small>{note}</small>}</dd></div>)}
      </dl>
      <div className={styles.next}>
        {nextPhase ? <>
          <p><strong>Next: Phase {nextPhase.number}</strong> {nextPhase.goal} <span>({plural(nextPhase.openTasks, "open task")})</span></p>
          {managed && <p id={warningId} className={styles.warning}><TriangleAlert aria-hidden /> One Above All manages this project. Agents start work on Phase {nextPhase.number} right away.</p>}
          {error && <div className={styles.error} role="alert">{error}</div>}
          <button type="button" className="button button-primary" disabled={starting} aria-describedby={managed ? warningId : undefined} onClick={() => void start()}>{starting ? "Starting…" : managed ? `Start Phase ${nextPhase.number} and its work` : `Start Phase ${nextPhase.number}`}</button>
        </> : <>
          <p>No later phase is planned yet.</p>
          <a className="button button-secondary" href={projectPhasesHref(window.location.href, projectKey)}>Plan the next phase</a>
        </>}
      </div>
    </>
  );
}
