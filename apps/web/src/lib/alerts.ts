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

export function alertSubject({ projectKey, taskNumber, phaseNumber }: Pick<AlertDelivery, "projectKey" | "taskNumber" | "phaseNumber">): string {
  return phaseNumber === null ? `${projectKey}-${taskNumber}` : `${projectKey} Phase ${phaseNumber}`;
}

export function alertTitle(delivery: Pick<AlertDelivery, "projectKey" | "taskNumber" | "phaseNumber" | "itemType">): string {
  const label = ALERT_ITEM_LABELS[delivery.itemType];
  return delivery.projectKey === null ? label : `${alertSubject(delivery)} · ${label}`;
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
