import { randomUUID } from "node:crypto";
import type { InboxItem, PhaseSummary } from "@taskforge/contracts";
import { RUN_LIMIT_ACTIONS } from "./alert-conversation.js";
import { AlertSendError, alertMessageKey, type AlertChannel } from "./alert-service.js";
import { redactArtifactText } from "./artifact-service.js";
import { InboxApplicationService } from "./inbox-service.js";
import type { AlertChannelEntity, AlertSubscriptionEntity } from "./models.js";
import type { UnitOfWork } from "./repositories.js";

export const ALERT_MAX_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 10_000;
const RETRY_BASE_MS = 30_000;
/** Longer than one send can take, so a second server never repeats an alert that is still being sent. */
const LEASE_MS = 60_000;

type Options = { now?: () => Date; logger?: { warn?: (details: Record<string, unknown>, message: string) => void } };

/**
 * Compares each person's "Needs you" list with the alerts already sent. It runs on its own timer,
 * apart from task changes, so a slow or broken channel can never delay or fail one. Reading the same
 * list the person sees also means access is checked again before every send.
 */
export class AlertDispatcher {
  private readonly inbox: InboxApplicationService;
  private readonly now: () => Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly unitOfWork: UnitOfWork, private readonly channel: AlertChannel, private readonly decrypt: (ciphertext: string) => string, private readonly options: Options = {}) {
    this.inbox = new InboxApplicationService(unitOfWork);
    this.now = options.now ?? (() => new Date());
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  tick(): Promise<void> {
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }

  private async run() {
    try {
      const { channel, people } = await this.unitOfWork.run(async ({ alerts }) => ({ channel: await alerts.findChannel(this.channel.id), people: await alerts.listActiveSubscriptions(this.channel.id) }));
      if (!channel) return;
      const credential = this.decrypt(channel.credentialCiphertext);
      for (const person of people) {
        // One person's problem must not stop everyone else's alerts.
        try { await this.alert(person, credential, channel); }
        catch { this.options.logger?.warn?.({ userId: person.userId }, "Could not check alerts for a person"); }
      }
    } catch {
      this.options.logger?.warn?.({}, "Could not check for alerts");
    }
  }

  private async alert(person: AlertSubscriptionEntity & { userRole: "ADMIN" | "MEMBER" }, credential: string, account: AlertChannelEntity) {
    const channel = this.channel.id;
    const items = new Map((await this.inbox.list({ actor: { userId: person.userId, kind: "HUMAN", role: person.userRole, tokenScopes: null } })).map((item) => [item.id, item]));
    const now = this.now().toISOString();
    const due = await this.unitOfWork.run(async ({ alerts }) => {
      const current = await alerts.findSubscription(person.userId, channel);
      if (!current?.enabled || current.destination !== person.destination) return [];
      const open = new Set(await alerts.listOpenItems(person.userId, channel));
      await alerts.closeItems(person.userId, channel, now, [...open].filter((id) => !items.has(id)));
      for (const item of items.values()) if (!open.has(item.id)) await alerts.openItem({ id: randomUUID(), userId: person.userId, channel, itemId: item.id, itemType: item.type, taskId: item.taskId, phaseId: item.phase?.id ?? null, alert: true, now });
      return alerts.listDue(person.userId, channel, now);
    });
    for (const { id, itemId } of due) {
      const item = items.get(itemId);
      if (item) await this.send(id, item, person.destination!, credential, account);
    }
  }

  private async send(id: string, item: InboxItem, destination: string, credential: string, account: AlertChannelEntity) {
    const claimedAt = this.now();
    const attempt = await this.unitOfWork.run(({ alerts }) => alerts.claim(id, claimedAt.toISOString(), new Date(claimedAt.getTime() + LEASE_MS).toISOString()));
    if (attempt === null) return;
    let messageId: string | null;
    try {
      messageId = await this.channel.send(credential, destination, alertText(item, account.publicUrl), item.type === "RUN_LIMIT_REQUEST" ? { actions: RUN_LIMIT_ACTIONS } : {});
    } catch (error) {
      const failure = error instanceof AlertSendError ? error : new AlertSendError("The alert could not be sent");
      const now = this.now();
      const final = failure.permanent || attempt >= ALERT_MAX_ATTEMPTS;
      const delay = Math.max(failure.retryAfterMs, RETRY_BASE_MS * 2 ** (attempt - 1));
      await this.unitOfWork.run(({ alerts }) => alerts.markFailedAttempt(id, { error: failure.message, nextAttemptAt: final ? null : new Date(now.getTime() + delay).toISOString(), now: now.toISOString() }));
      this.options.logger?.warn?.({ deliveryId: id, attempt, final, reason: failure.message }, "Alert could not be sent");
      return;
    }
    await this.unitOfWork.run(({ alerts }) => alerts.markDelivered(id, this.now().toISOString(), messageId && alertMessageKey(account.accountId, destination, messageId)));
  }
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
