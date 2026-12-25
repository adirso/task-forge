import { useState, type FormEvent, type ReactNode } from "react";
import { CircleAlert, CircleHelp, CirclePause, Gauge, GitMerge, Inbox, ListChecks, Scale } from "lucide-react";
import type { InboxItem, InboxItemType } from "@taskforge/contracts";
import { api, ApiError } from "../../lib/api";
import { taskHref } from "../../lib/dashboardNav";
import { createRequestId } from "../../lib/inbox";
import { formatAge } from "../../lib/runObservability";
import { HoldActions, RunLimitDetails } from "../../components/HoldActions";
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
};

export function InboxPage({ items, loadFailed, onRefresh, onResolved }: InboxPageProps) {
  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <h1>Needs you</h1>
        <p>Everything waiting on you, across your projects.</p>
      </header>
      {loadFailed && <div className={styles.loadError} role="alert">Could not refresh your inbox. <button type="button" onClick={onRefresh}>Try again</button></div>}
      {items === null ? !loadFailed && <p className={styles.loading}>Loading…</p>
        : items.length === 0 ? <div className={styles.empty}><Inbox /><strong>Nothing needs you</strong><span>Agent questions, plans, merges, decisions and failed runs will appear here.</span></div>
        : <div className={styles.list}>{items.map((item) => <InboxCard key={item.id} item={item} onRefresh={onRefresh} onResolved={onResolved} />)}</div>}
    </div>
  );
}

function formatWait(milliseconds: number) {
  const days = Math.floor(milliseconds / 86_400_000);
  return days >= 2 ? `${days}d` : formatAge(milliseconds);
}

function InboxCard({ item, onRefresh, onResolved }: { item: InboxItem } & Pick<InboxPageProps, "onRefresh" | "onResolved">) {
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const { label, icon, tone } = typeMeta[item.type];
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
    <article className={`${styles.card} ${tone ?? ""}`} aria-label={`${label}: ${taskKey} ${item.taskTitle}`}>
      <div className={styles.meta}>
        <span className={styles.badge}>{icon}{label}</span>
        <span className={styles.project}>{item.projectName}</span>
        <time dateTime={item.waitingSince} title={new Date(item.waitingSince).toLocaleString()}>{formatWait(Date.now() - Date.parse(item.waitingSince))}</time>
      </div>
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
    </article>
  );
}
