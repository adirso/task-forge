import type { AlertItemType, InboxItem, PhaseSummary } from "@taskforge/contracts";
import { redactArtifactText } from "./artifact-service.js";
import type { RequestContext } from "./context.js";
import { InboxApplicationService } from "./inbox-service.js";
import type { UnitOfWork } from "./repositories.js";

export interface AlertItem {
  id: string;
  type: AlertItemType;
  phase?: PhaseSummary;
  taskId: string | null;
  /** The message to send. It never includes text that agents or errors produced, because that can contain secrets. */
  text: (publicUrl: string) => string;
}

/** Everything a person should be alerted about: their "Needs you" list and, for administrators, failing backups. */
export async function listAlertItems(unitOfWork: UnitOfWork, context: RequestContext): Promise<AlertItem[]> {
  const inbox = (await new InboxApplicationService(unitOfWork).list(context)).map((item): AlertItem => ({ id: item.id, type: item.type, taskId: item.taskId, phase: item.phase, text: (publicUrl) => alertText(item, publicUrl) }));
  if (context.actor.kind !== "HUMAN" || context.actor.role !== "ADMIN") return inbox;
  const failingSince = (await unitOfWork.run(({ backupSchedule }) => backupSchedule.find()))?.failingSince;
  if (!failingSince) return inbox;
  // The id stays the same until a backup succeeds, so repeated failures send one alert.
  return [...inbox, { id: `BACKUP_FAILED:${failingSince}`, type: "BACKUP_FAILED", taskId: null, text: (publicUrl) => `The scheduled database backup failed\n\nOpen Settings to see why.\n${publicUrl}/?settings=backup` }];
}

/** Leaves out the question, plan or error itself: agents write those, and they can contain secrets. */
function alertText(item: InboxItem, publicUrl: string) {
  if (item.phase) return `Phase complete\n\n${item.projectKey} Phase ${item.phase.number}: ${redactArtifactText(item.phase.goal).slice(0, 200)}\n${phaseFigures(item.phase)}\n\n${publicUrl}/?view=inbox`;
  const key = `${item.projectKey}-${item.taskNumber}`;
  const link = `${publicUrl}/?view=board&project=${encodeURIComponent(item.projectKey)}&task=${encodeURIComponent(key)}`;
  const hint = item.type === "AGENT_QUESTION" ? "\n\nOpen the link to read the question, then reply to this message with your answer." : "";
  return `${item.reason}\n\n${key}: ${redactArtifactText(item.taskTitle).slice(0, 200)}\n${link}${hint}`;
}

const amount = (value: number, word: string) => `${value.toLocaleString("en-US")} ${word}${value === 1 ? "" : "s"}`;

function phaseFigures(phase: PhaseSummary) {
  const partly = (runs: number) => runs < phase.agentRuns ? ` (from ${runs} of ${amount(phase.agentRuns, "run")})` : "";
  const dollars = (phase.costMicros ?? 0) / 1_000_000;
  return [
    `${amount(phase.shippedTasks, "task")} shipped, ${phase.cancelledTasks} cancelled`,
    `${amount(phase.pullRequests, "pull request")}, ${phase.mergedPullRequests} merged`,
    amount(phase.agentRuns, "agent run"),
    `Tokens: ${phase.totalTokens === null ? "unknown" : `${phase.totalTokens.toLocaleString("en-US")}${partly(phase.tokenRuns)}`}`,
    `Cost: ${phase.costMicros === null ? "unknown" : `$${dollars.toFixed(dollars > 0 && dollars < 0.01 ? 4 : 2)}${partly(phase.costRuns)}`}`,
  ].join("\n");
}
