import type { AlertDelivery, AlertItemType } from "@taskforge/contracts";

export const ALERT_ITEM_LABELS: Record<AlertItemType, string> = {
  AGENT_QUESTION: "Agent question",
  PLAN_APPROVAL: "Plan approval",
  MERGE_DECISION: "Merge decision",
  PENDING_DECISION: "Decision",
  RUN_LIMIT_REQUEST: "More agent runs",
  TASK_STUCK: "Stuck task",
  FAILED_RUN: "Failed run",
  PHASE_COMPLETE: "Phase complete",
  BACKUP_FAILED: "Failed backup",
};

/** What the alert was about. Alerts about the server have no task. */
export function alertSubject({ projectKey, taskNumber, phaseNumber, itemType }: Pick<AlertDelivery, "projectKey" | "taskNumber" | "phaseNumber" | "itemType">): string {
  if (phaseNumber !== null) return `${projectKey} Phase ${phaseNumber} · ${ALERT_ITEM_LABELS[itemType]}`;
  return projectKey === null ? ALERT_ITEM_LABELS[itemType] : `${projectKey}-${taskNumber} · ${ALERT_ITEM_LABELS[itemType]}`;
}

export function describeAlertDelivery({ status, attemptCount, lastError }: AlertDelivery): string {
  const attempts = `${attemptCount} ${attemptCount === 1 ? "attempt" : "attempts"}`;
  const reason = lastError ? `: ${lastError}` : "";
  if (status === "DELIVERED") return "Sent";
  if (status === "CANCELLED") return "Not needed any more";
  if (status === "FAILED") return `Failed after ${attempts}${reason}`;
  return attemptCount ? `Trying again after ${attempts}${reason}` : "Waiting to send";
}

/** A link to this address would not open on a phone. */
export function opensOnlyHere(address: string): boolean {
  try { return /^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(address).hostname); } catch { return false; }
}
