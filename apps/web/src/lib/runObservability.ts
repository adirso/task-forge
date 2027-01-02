import type { AgentLog, AgentRun } from "./api";

export type RunHealthKind = "LIVE" | "WAITING" | "PAUSED" | "WAITING_FOR_INPUT" | "STALE" | "TIMED_OUT" | "FAILED" | "COMPLETED" | "CANCELLED";
export interface RunHealth { kind: RunHealthKind; label: string; detail: string; stale: boolean; }

const WAITING_PATTERN = /\b(waiting|awaiting|permission|approval|input|prompt)\b/i;

export function getRunHealth(run: AgentRun, now = Date.now()): RunHealth {
  if (run.controlState === "PAUSED") return { kind: "PAUSED", label: "Paused", detail: "Paused by an operator", stale: false };
  if (run.controlState === "WAITING_FOR_INPUT") return { kind: "WAITING_FOR_INPUT", label: "Needs input", detail: run.inputRequest || "The provider requested operator input", stale: false };
  if (run.controlState === "HUMAN_TAKEOVER") return { kind: "CANCELLED", label: "Human takeover", detail: "An operator took ownership of this task", stale: false };
  if (run.status === "SUCCEEDED") return { kind: "COMPLETED", label: "Completed", detail: "Provider run completed", stale: false };
  if (run.status === "FAILED") return { kind: "FAILED", label: "Failed", detail: run.lastError || "Provider run failed", stale: true };
  if (run.status === "CANCELLED") return { kind: "CANCELLED", label: "Cancelled", detail: "Run was cancelled", stale: false };
  if (run.status === "PENDING" && run.retryAt) return { kind: "WAITING", label: waitsForRepair(run) ? "Repair scheduled" : "Waiting for provider limit", detail: `Next attempt ${formatNextAttempt(run.retryAt, now)}. ${(waitsForRepair(run) ? run.repairReason : run.retryReason) ?? ""}`.trim(), stale: false };
  if (run.timeoutAt && Date.parse(run.timeoutAt) <= now) return { kind: "TIMED_OUT", label: "Timed out", detail: "The configured run timeout has elapsed", stale: true };
  if (run.status === "PENDING") return { kind: "WAITING", label: "Waiting to start", detail: "Queued for a provider", stale: false };
  if (run.leaseExpiresAt && Date.parse(run.leaseExpiresAt) <= now) return { kind: "STALE", label: "Lease expired", detail: "No active lease is holding this run", stale: true };
  const lastSignal = run.heartbeatAt || run.updatedAt;
  if (now - Date.parse(lastSignal) > 75_000) return { kind: "STALE", label: "Heartbeat stale", detail: `Last activity ${formatAge(now - Date.parse(lastSignal))} ago`, stale: true };
  return { kind: "LIVE", label: "Live", detail: run.heartbeatAt ? `Heartbeat ${formatAge(now - Date.parse(run.heartbeatAt))} ago` : "Waiting for first heartbeat", stale: false };
}

/** Which model a run used. Runners without a model label report nothing, which only matters once a run was escalated. */
export function runModelLabel(run: AgentRun): string | null {
  if (run.model) return `Model ${run.model}`;
  if (run.requestedModel) return `Model ${run.requestedModel} requested`;
  return run.escalationStatus && run.status !== "PENDING" ? "Model not reported" : null;
}

export function inactivityLabel(run: AgentRun, logs: AgentLog[], now: number): string | null {
  if (run.status !== "RUNNING" || run.controlState !== "ACTIVE") return null;
  let last = Date.parse(run.createdAt);
  for (const log of logs) {
    if (log.runId !== run.id) continue;
    const started = log.stream === "system" && log.category === "lifecycle" && log.content.startsWith("Smithy started ");
    if (started || (log.stream === "stdout" && log.category === "output" && log.content.trim())) {
      last = Math.max(last, Date.parse(log.createdAt));
    }
  }
  const minutes = Math.floor((now - last) / 60_000);
  return minutes >= 1 ? `No activity for ${minutes} minute${minutes === 1 ? "" : "s"}` : null;
}

export function latestRunLog(logs: AgentLog[], runId: string): AgentLog | null {
  return runLogs(logs, runId)[0] ?? null;
}

export function runLogs(logs: AgentLog[], runId: string, limit = 5): AgentLog[] {
  return logs.filter((log) => log.runId === runId).sort((a, b) => b.sequence - a.sequence || Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, limit);
}

export function runIsWaitingForInput(log: AgentLog | null): boolean {
  return Boolean(log && WAITING_PATTERN.test(log.content));
}

export function formatAge(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** An automatic repair that has not started yet. A provider limit always leaves a reason. */
export function waitsForRepair(run: AgentRun): boolean {
  return run.status === "PENDING" && Boolean(run.retryAt && run.repairKind) && !run.retryReason;
}

/** When a waiting run is tried again, for example "at 14:05 (in 12m)". The date is added when it is not today. */
export function formatNextAttempt(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  if (at.getTime() <= now) return "in a moment";
  const today = at.toDateString() === new Date(now).toDateString();
  const time = new Intl.DateTimeFormat(undefined, today ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" }).format(at);
  return `at ${time} (in ${formatAge(at.getTime() - now)})`;
}

export function formatCountdown(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const remaining = Date.parse(iso) - now;
  return remaining <= 0 ? "expired" : `${formatAge(remaining)} remaining`;
}
