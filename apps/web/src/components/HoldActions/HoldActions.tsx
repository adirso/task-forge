import { useState } from "react";
import type { RunLimitRequest } from "@taskforge/contracts";
import { api, ApiError } from "../../lib/api";
import styles from "./HoldActions.module.css";

const NEXT_STEP: Record<RunLimitRequest["nextKind"], string> = { IMPLEMENTATION: "Implementation", REVIEW: "Review", FIX: "Fix", RE_REVIEW: "Re-review" };

export function RunLimitDetails({ request }: { request: RunLimitRequest }) {
  return (
    <dl className={styles.details}>
      <dt>Agent runs used</dt><dd>{request.runCount} of {request.runLimit}</dd>
      <dt>Fix rounds</dt><dd>{request.fixRounds}</dd>
      <dt>Next step</dt><dd>{NEXT_STEP[request.nextKind]}</dd>
      {request.findings.length > 0 && <><dt>Open findings</dt><dd><ul>{request.findings.map((finding, index) => <li key={index}>{finding}</li>)}</ul></dd></>}
    </dl>
  );
}

/** The owner's answer to One Above All: let it continue, or decide about more agent runs. */
export function HoldActions({ taskId, taskKey, runLimitHoldId, stopped = false, onDone, onFailed }: {
  taskId: string;
  taskKey: string;
  /** Set when the task needs more agent runs. */
  runLimitHoldId?: string;
  stopped?: boolean;
  onDone: () => void;
  /** Someone else may have answered already. */
  onFailed?: () => void;
}) {
  const [additionalRuns, setAdditionalRuns] = useState(2);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  async function send(action: () => Promise<unknown>) {
    setSending(true); setError("");
    try { await action(); onDone(); }
    catch (reason) { setError(reason instanceof ApiError ? reason.message : "Could not send your answer"); onFailed?.(); }
    finally { setSending(false); }
  }

  return (
    <div className={styles.root} role="group" aria-label={`Answer One Above All about ${taskKey}`}>
      {error && <div className={styles.error} role="alert">{error}</div>}
      {runLimitHoldId ? <>
        <label className={styles.runs}>More runs<select value={additionalRuns} onChange={(event) => setAdditionalRuns(Number(event.target.value))}>{Array.from({ length: 10 }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}</select></label>
        {!stopped && <button type="button" className="button button-secondary" disabled={sending} onClick={() => void send(() => api.decideRunLimit(taskId, { holdId: runLimitHoldId, approve: false, additionalRuns: 1 }))}>Stop here</button>}
        <button type="button" className="button button-primary" disabled={sending} onClick={() => void send(() => api.decideRunLimit(taskId, { holdId: runLimitHoldId, approve: true, additionalRuns }))}>Allow more runs</button>
      </> : <button type="button" className="button button-primary" disabled={sending} onClick={() => void send(() => api.releaseHold(taskId))}>Let One Above All continue</button>}
    </div>
  );
}
