import { useState, type FormEvent, type ReactNode } from "react";
import { CircleAlert, CircleHelp, CirclePause, Flag, Gauge, GitMerge, Inbox, ListChecks, Scale } from "lucide-react";
import type { InboxItem, InboxItemType, InboxPhaseItem, InboxTaskItem } from "@taskforge/contracts";
import { api, ApiError } from "../../lib/api";
import { projectBoardHref, taskHref } from "../../lib/dashboardNav";
import { createRequestId } from "../../lib/inbox";
import { formatAge } from "../../lib/runObservability";
import { HoldActions, RunLimitDetails } from "../../components/HoldActions";
import { PhaseSummaryPanel } from "./parts/PhaseSummaryPanel";
import type { InboxPageProps } from "./types";
import styles from "./InboxPage.module.css";

const typeMeta: Record<InboxItemType, { label: string; icon: ReactNode; tone: string | undefined }> = {
  AGENT_QUESTION: { label: "Question", icon: <CircleHelp />, tone: styles.question },
  PLAN_APPROVAL: { label: "Plan", icon: <ListChecks />, tone: styles.plan },
  MERGE_DECISION: { label: "Merge", icon: <GitMerge />, tone: styles.merge },
  PENDING_DECISION: { label: "Decision", icon: <Scale />, tone: styles.decision },
  RUN_LIMIT_REQUEST: { label: "Run limit", icon: <Gauge />, tone: styles.decision },
  TASK_STUCK: { label: "Stuck", icon: <CirclePause />, tone: styles.failed },
  FAILED_RUN: { label: "Failed run", icon: <CircleAlert />, tone: styles.failed },
  PHASE_COMPLETE: { label: "Phase complete", icon: <Flag />, tone: styles.phase },
};

export function InboxPage({ items, loadFailed, onRefresh, onResolved, onPhaseStarted }: InboxPageProps) {
  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <h1>Needs you</h1>
        <p>Everything waiting on you, across your projects.</p>
      </header>
      {loadFailed && <div className={styles.loadError} role="alert">Could not refresh your inbox. <button type="button" onClick={onRefresh}>Try again</button></div>}
      {items === null ? !loadFailed && <p className={styles.loading}>Loading…</p>
        : items.length === 0 ? <div className={styles.empty}><Inbox /><strong>Nothing needs you</strong><span>Agent questions, plans, merges, decisions, failed runs and finished phases will appear here.</span></div>
        : <div className={styles.list}>{items.map((item) => item.phase
          ? <PhaseCard key={item.id} item={item} onRefresh={onRefresh} onStarted={() => { onResolved(item.id); onPhaseStarted(item.projectId); }} />
          : <TaskCard key={item.id} item={item} onRefresh={onRefresh} onResolved={onResolved} />)}</div>}
    </div>
  );
}

function formatWait(milliseconds: number) {
  const days = Math.floor(milliseconds / 86_400_000);
  return days >= 2 ? `${days}d` : formatAge(milliseconds);
}

function CardShell({ item, name, children }: { item: InboxItem; name: string; children: ReactNode }) {
  const { label, icon, tone } = typeMeta[item.type];
  return (
    <article className={`${styles.card} ${tone ?? ""}`} aria-label={`${label}: ${name}`}>
      <div className={styles.meta}>
        <span className={styles.badge}>{icon}{label}</span>
        <span className={styles.project}>{item.projectName}</span>
        <time dateTime={item.waitingSince} title={new Date(item.waitingSince).toLocaleString()}>{formatWait(Date.now() - Date.parse(item.waitingSince))}</time>
      </div>
      {children}
    </article>
  );
}

function PhaseCard({ item, onRefresh, onStarted }: { item: InboxPhaseItem; onRefresh: () => void; onStarted: () => void }) {
  const name = `${item.projectKey} Phase ${item.phase.number}`;
  return (
    <CardShell item={item} name={`${name} ${item.phase.goal}`}>
      <a className={styles.task} href={projectBoardHref(window.location.href, item.projectKey)}><span>{name}</span>{item.phase.goal}</a>
      <p className={styles.reason}>{item.reason}</p>
      <PhaseSummaryPanel projectKey={item.projectKey} phase={item.phase} onStarted={onStarted} onFailed={onRefresh} />
    </CardShell>
  );
}

function TaskCard({ item, onRefresh, onResolved }: { item: InboxTaskItem } & Pick<InboxPageProps, "onRefresh" | "onResolved">) {
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const taskKey = `${item.projectKey}-${item.taskNumber}`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!item.runId || item.controlVersion === null || !answer.trim() || sending) return;
    setSending(true); setError("");
    try {
      await api.interveneRun(item.runId, createRequestId(), { action: "ANSWER", controlVersion: item.controlVersion, input: answer.trim() });
      onResolved(item.id);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : "Could not send your answer");
      // Someone else may already have answered it.
      onRefresh();
    } finally { setSending(false); }
  }

  return (
    <CardShell item={item} name={`${taskKey} ${item.taskTitle}`}>
      <a className={styles.task} href={taskHref(window.location.href, item.projectKey, item.taskNumber)}><span>{taskKey}</span>{item.taskTitle}</a>
      <p className={styles.reason}>{item.reason}</p>
      {item.detail && <p className={styles.detail}>{item.detail}</p>}
      {item.runLimitRequest && <RunLimitDetails request={item.runLimitRequest} />}
      {item.runLimitRequest ? <HoldActions taskId={item.taskId} taskKey={taskKey} runLimitHoldId={item.runLimitRequest.holdId} onDone={() => onResolved(item.id)} onFailed={onRefresh} />
        : item.type === "TASK_STUCK" && !item.waitsForAgent && <HoldActions taskId={item.taskId} taskKey={taskKey} onDone={() => onResolved(item.id)} onFailed={onRefresh} />}
      {item.type === "AGENT_QUESTION" && (
        <form className={styles.answer} onSubmit={submit}>
          <textarea aria-label={`Answer ${taskKey}`} rows={2} maxLength={4000} value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder="Type your answer" />
          {error && <div className={styles.error} role="alert">{error}</div>}
          <button type="submit" className="button button-primary" disabled={sending || !answer.trim()}>{sending ? "Sending…" : "Answer & resume"}</button>
        </form>
      )}
    </CardShell>
  );
}
