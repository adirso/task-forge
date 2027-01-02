import { randomUUID } from "node:crypto";
import { agentRunInterventionSchema, type InboxTaskItem, type InboxItemType } from "@taskforge/contracts";
import { alertMessageKey, type AlertAction, type AlertIncoming, type AlertLink } from "./alert-service.js";
import type { RequestContext } from "./context.js";
import { ApplicationError, ConflictError } from "./errors.js";
import { InboxApplicationService } from "./inbox-service.js";
import { ManagementApplicationService } from "./management-service.js";
import type { AlertChannelEntity } from "./models.js";
import type { UnitOfWork } from "./repositories.js";
import { AgentRunApplicationService } from "./run-service.js";

const ALLOW_RUNS = 2;
const ALLOW = "runs:allow";
const STOP = "runs:stop";
/** The same choices as the web app, which also lets the person pick another number. */
export const RUN_LIMIT_ACTIONS: AlertAction[] = [{ id: ALLOW, label: `Allow ${ALLOW_RUNS} more runs` }, { id: STOP, label: "Stop here" }];

const HOW_TO_CONNECT = "To get alerts here, open TaskForge, go to Settings > Alerts, choose Connect Telegram, and press Start from there.";
const HOW_TO_ANSWER = "To pause work, send /pause PROJECT or /pause workspace followed by an optional --now and a reason. Use /resume with a scope and reason to resume. To answer an agent, reply to the alert about its question.";
const CLOSED = "This was already answered or is no longer waiting for you. Nothing was changed.";
const DECIDED_IN_APP: InboxItemType[] = ["PLAN_APPROVAL", "MERGE_DECISION"];

/** `settled` means the buttons under the alert no longer do anything. */
export interface AlertResponse { text: string; settled?: boolean; }

/**
 * Turns what a person does in the chat into the same service calls the web app makes, as that person.
 * Responses never repeat the question or the answer.
 */
export class AlertConversation {
  private readonly inbox: InboxApplicationService;
  private readonly runs: AgentRunApplicationService;
  private readonly management: ManagementApplicationService;

  constructor(private readonly unitOfWork: UnitOfWork, private readonly connect: (link: AlertLink) => Promise<{ userName: string } | null>) {
    this.inbox = new InboxApplicationService(unitOfWork);
    this.runs = new AgentRunApplicationService(unitOfWork);
    this.management = new ManagementApplicationService(unitOfWork);
  }

  async respond(account: AlertChannelEntity, message: AlertIncoming): Promise<AlertResponse> {
    if (message.type === "START") return this.start(account, message.code, message);
    if (!(await this.isConnected(account, message.destination))) return { text: `This chat is not connected to TaskForge. ${HOW_TO_CONNECT}` };
    if (message.type === "OTHER" && message.command) return this.workCommand(account, message.destination, message.command);
    return message.type === "OTHER" ? { text: HOW_TO_ANSWER } : this.answer(account, message);
  }

  private readonly confirmations = new Map<string, { userId: string; scope: string; code: string; expires: number; paused: boolean; stopNow: boolean; reason: string }>();

  private async workCommand(account: AlertChannelEntity, destination: string, command: string) {
    const key = JSON.stringify([account.accountId, destination]);
    const pending = this.confirmations.get(key);
    const match = /^\/(pause|resume)\s+(\S+)\s+(?:(--now)\s+)?(.{1,500})$/i.exec(command.trim());
    const confirm = /^\/confirm\s+(\w+)$/i.exec(command.trim());
    if (!match && !confirm) return { text: HOW_TO_ANSWER };
    const person = await this.unitOfWork.run(async r => {
      const id = await r.alerts.connectedUser(account.channel, destination);
      const user = id && await r.users.findById(id);
      if (!user || user.kind !== "HUMAN" || user.deactivatedAt) return null;
      const project = match && match[2]!.toLowerCase() !== "workspace" ? await r.projects.findByKey(match[2]!.toUpperCase()) : null;
      if (match && !project && match[2]!.toLowerCase() !== "workspace") return null;
      if (match && user.role !== "ADMIN" && user.id !== project?.ownerId) return null;
      return { user, project };
    });
    if (!person) return { text: "Only the project owner or an administrator can do that." };
    const { user, project } = person;
    if (match) {
      const paused = match[1]!.toLowerCase() === "pause";
      const stopNow = paused && Boolean(match[3]);
      const code = randomUUID().slice(0, 8);
      this.confirmations.set(key, { userId: user.id, scope: project?.id ?? "workspace", code, expires: Date.now() + 120000, paused, stopNow, reason: match[4]! });
      return { text: `${paused ? "Pause" : "Resume"} agent work for ${project?.key ?? "the whole workspace"}?${paused ? stopNow ? " Stop active runs now." : " Active runs can finish." : ""} Send /confirm ${code} within two minutes.` };
    }
    if (!pending || pending !== this.confirmations.get(key) || pending.code !== confirm?.[1] || pending.expires < Date.now() || pending.userId !== user.id) return { text: CLOSED };
    this.confirmations.delete(key);
    try {
      await this.runs.controlWork({ actor: { userId: user.id, name: user.name, kind: user.kind, role: user.role, tokenScopes: null } }, pending.scope, pending);
      return { text: pending.paused ? "Agent work paused." : "Pause lifted. Individually paused runs stay paused." };
    } catch (error) {
      if (error instanceof ApplicationError) return { text: "Could not change agent work. Check your access in TaskForge." };
      throw error;
    }
  }

  private async start(account: AlertChannelEntity, code: string | null, { destination, label }: AlertIncoming): Promise<AlertResponse> {
    const person = code ? await this.connect({ code, destination, label }) : null;
    if (person) return { text: `Connected to TaskForge as ${person.userName}. You will get a message here when something new needs you.` };
    if (await this.isConnected(account, destination)) return { text: `This chat is already connected to TaskForge. ${HOW_TO_ANSWER}` };
    return { text: code ? `This link was already used or has expired, so nothing was connected. ${HOW_TO_CONNECT}` : `This is the TaskForge alert bot. ${HOW_TO_CONNECT}` };
  }

  private async answer(account: AlertChannelEntity, message: Extract<AlertIncoming, { type: "REPLY" | "ACTION" }>): Promise<AlertResponse> {
    const found = await this.unitOfWork.run(async ({ alerts, users }) => {
      const alert = await alerts.findByMessage(alertMessageKey(account.accountId, message.destination, message.alertId));
      if (!alert) return null;
      const [subscription, user] = [await alerts.findSubscription(alert.userId, account.channel), await users.findById(alert.userId)];
      // The alert may be from before this person connected another chat.
      const connected = subscription?.destination === message.destination && user?.kind === "HUMAN" && !user.deactivatedAt;
      return { alert, user: connected ? user : null };
    });
    if (!found) return { text: `That message is not waiting for an answer. ${HOW_TO_ANSWER}` };
    const { alert, user } = found;
    if (!user) return { text: `The person this alert was for is no longer connected to this chat. Nothing was changed. ${HOW_TO_CONNECT}`, settled: true };
    if (alert.itemType === "BACKUP_FAILED") return { text: "Open Settings in TaskForge to check the backup schedule." };
    if (DECIDED_IN_APP.includes(alert.itemType)) return { text: "Plans and merges are decided in TaskForge. Open the link in the alert." };

    const context: RequestContext = { actor: { userId: user.id, name: user.name, kind: user.kind, role: user.role, tokenScopes: null } };
    // The item id includes the version of the question, so an old alert cannot answer a newer one.
    const item = (await this.inbox.list(context)).find(({ id }) => id === alert.itemId);
    if (!item) return { text: CLOSED, settled: true };
    try {
      if (item.type === "AGENT_QUESTION") return await this.answerQuestion(context, item, message, alertMessageKey(account.accountId, message.destination, message.messageId));
      if (item.type === "RUN_LIMIT_REQUEST") return await this.answerRunLimit(context, item, message);
      return { text: "This alert cannot be answered from the chat. Open the link in it." };
    } catch (error) {
      // Someone answered in the moment since the list was read.
      if (error instanceof ConflictError) return { text: CLOSED, settled: true };
      if (error instanceof ApplicationError) return { text: `Your answer was not accepted: ${error.message}.` };
      throw error;
    }
  }

  private async answerQuestion(context: RequestContext, item: InboxTaskItem, message: AlertIncoming, key: string): Promise<AlertResponse> {
    if (message.type !== "REPLY" || !message.text?.trim()) return { text: "Only text answers work here. Reply to the alert with a text message." };
    const input = agentRunInterventionSchema.safeParse({ action: "ANSWER", controlVersion: item.controlVersion, input: message.text });
    if (!input.success) return { text: "That answer is too long, so it was not sent. Use up to 4,000 characters." };
    await this.runs.intervene(context, item.runId!, `alert:${key}`, input.data);
    return { text: `Your answer to ${taskKey(item)} was sent. The agent will continue.` };
  }

  private async answerRunLimit(context: RequestContext, item: InboxTaskItem, message: AlertIncoming): Promise<AlertResponse> {
    const action = message.type === "ACTION" ? message.action : null;
    if (action !== ALLOW && action !== STOP) return { text: "Use the buttons under the alert to answer this one." };
    const approve = action === ALLOW;
    await this.management.decideRunLimit(context, item.taskId, { holdId: item.runLimitRequest!.holdId, approve, additionalRuns: ALLOW_RUNS });
    return { text: approve ? `Allowed ${ALLOW_RUNS} more runs for ${taskKey(item)}.` : `Stopped ${taskKey(item)}. You can still allow more runs in TaskForge.`, settled: true };
  }

  private isConnected(account: AlertChannelEntity, destination: string) {
    return this.unitOfWork.run(({ alerts }) => alerts.isConnected(account.channel, destination));
  }
}

const taskKey = (item: InboxTaskItem) => `${item.projectKey}-${item.taskNumber}`;
