import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AlertChannelId, AlertChannelInfo, AlertDelivery, AlertPreferences } from "@taskforge/contracts";
import type { RequestContext } from "./context.js";
import { ForbiddenError, ValidationError } from "./errors.js";
import { InboxApplicationService } from "./inbox-service.js";
import type { AlertChannelEntity, AlertSubscriptionEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";

const LINK_LIFETIME_MS = 15 * 60_000;

export interface AlertLink { code: string; destination: string; label: string; }

/** A button under an alert. */
export interface AlertAction { id: string; label: string; }

/** Something a person did in their private chat with the bot. `alertId` is the message they answered. */
export type AlertIncoming = { destination: string; label: string; messageId: string } & (
  | { type: "START"; code: string | null }
  | { type: "REPLY"; alertId: string; text: string | null }
  | { type: "ACTION"; alertId: string; action: string; actionId: string }
  | { type: "OTHER" }
);

/** One way to reach people outside the browser. Failures must be thrown as AlertSendError. */
export interface AlertChannel {
  readonly id: AlertChannelId;
  /** Check a credential and return the account it belongs to. */
  identify(credential: string): Promise<{ accountId: string; accountName: string }>;
  /** Where a person goes to prove a destination is theirs. */
  linkUrl(accountName: string, code: string): string;
  /**
   * What people sent after `cursor`, oldest first. Passing a cursor also drops everything up to it, so pass
   * one only once it has been handled. `message` is null for anything that is not from a private chat.
   */
  read(credential: string, cursor: string | null): Promise<Array<{ cursor: string; message: AlertIncoming | null }>>;
  /** Returns the id of the sent message, if the channel gives one. */
  send(credential: string, destination: string, text: string, options?: { replyTo?: string; actions?: AlertAction[] }): Promise<string | null>;
  /** Tell the person's app that their button press arrived. */
  confirmAction(credential: string, actionId: string): Promise<void>;
  removeActions(credential: string, destination: string, messageId: string): Promise<void>;
}

/** The message is stored and shown to people, so it must never contain a credential. */
export class AlertSendError extends Error {
  readonly permanent: boolean;
  readonly retryAfterMs: number;
  constructor(message: string, options: { permanent?: boolean; retryAfterMs?: number } = {}) {
    super(message);
    this.name = "AlertSendError";
    this.permanent = options.permanent ?? false;
    this.retryAfterMs = options.retryAfterMs ?? 0;
  }
}

const hashCode = (code: string) => createHash("sha256").update(code).digest("hex");
/** Names one message in one chat with one bot. Message ids repeat between chats and bots. */
export const alertMessageKey = (accountId: string, destination: string, messageId: string) => hashCode(`${accountId}:${destination}:${messageId}`);

export class AlertApplicationService {
  private readonly inbox: InboxApplicationService;

  constructor(
    private readonly unitOfWork: UnitOfWork,
    private readonly channel: AlertChannel,
    private readonly secrets: { encrypt: (value: string) => string; decrypt: (value: string) => string },
    private readonly now: () => Date = () => new Date(),
  ) { this.inbox = new InboxApplicationService(unitOfWork); }

  async preferences(context: RequestContext): Promise<AlertPreferences> {
    const userId = this.person(context);
    return this.unitOfWork.run(async ({ alerts }) => {
      const [channel, subscription] = [await alerts.findChannel(this.channel.id), await alerts.findSubscription(userId, this.channel.id)];
      const connected = Boolean(subscription?.destination);
      return {
        channel: this.channel.id, available: Boolean(channel), accountName: channel?.accountName ?? null, connected,
        destinationLabel: subscription?.destinationLabel ?? null, enabled: Boolean(connected && subscription?.enabled),
        lastError: connected ? await alerts.findLastError(userId, this.channel.id) : null,
        readError: channel ? await alerts.findReaderError(this.channel.id) : null,
      };
    });
  }

  async setEnabled(context: RequestContext, enabled: boolean) {
    const userId = this.person(context);
    const subscription = await this.unitOfWork.run(({ alerts }) => alerts.findSubscription(userId, this.channel.id));
    if (!subscription?.destination) throw new ValidationError("Connect Telegram first");
    if (enabled !== subscription.enabled) await this.save(context, { ...subscription, enabled });
    return this.preferences(context);
  }

  /** Start connecting: the person opens the returned address, which proves the chat is theirs. */
  async startLink(context: RequestContext) {
    const userId = this.person(context);
    const code = randomBytes(24).toString("base64url");
    const now = this.now();
    const expiresAt = new Date(now.getTime() + LINK_LIFETIME_MS).toISOString();
    return this.unitOfWork.run(async ({ alerts }) => {
      const channel = this.required(await alerts.findChannel(this.channel.id));
      const existing = await alerts.findSubscription(userId, this.channel.id);
      await alerts.saveSubscription({
        userId, channel: this.channel.id, enabled: existing?.enabled ?? false, destination: existing?.destination ?? null, destinationLabel: existing?.destinationLabel ?? null,
        linkCodeHash: hashCode(code), linkExpiresAt: expiresAt, updatedAt: now.toISOString(),
      });
      return { url: this.channel.linkUrl(channel.accountName, code), expiresAt };
    });
  }

  async disconnect(context: RequestContext) {
    const userId = this.person(context);
    await this.unitOfWork.run(async ({ alerts }) => {
      const now = this.now().toISOString();
      await alerts.closeItems(userId, this.channel.id, now);
      if (await alerts.findSubscription(userId, this.channel.id)) await alerts.saveSubscription({ userId, channel: this.channel.id, enabled: false, destination: null, destinationLabel: null, linkCodeHash: null, linkExpiresAt: null, updatedAt: now });
    });
    return this.preferences(context);
  }

  async sendTest(context: RequestContext) {
    const userId = this.person(context);
    const { channel, subscription } = await this.unitOfWork.run(async ({ alerts }) => ({ channel: await alerts.findChannel(this.channel.id), subscription: await alerts.findSubscription(userId, this.channel.id) }));
    if (!channel || !subscription?.destination) throw new ValidationError("Connect Telegram first");
    await this.reportFailure(this.channel.send(this.secrets.decrypt(channel.credentialCiphertext), subscription.destination, `This is a test alert from TaskForge.\n\n${channel.publicUrl}/`));
  }

  async channelInfo(context: RequestContext): Promise<AlertChannelInfo | null> {
    this.admin(context);
    return this.info(await this.unitOfWork.run(({ alerts }) => alerts.findChannel(this.channel.id)));
  }

  async saveChannel(context: RequestContext, input: { token?: string; publicUrl: string }) {
    this.admin(context);
    const existing = await this.unitOfWork.run(({ alerts }) => alerts.findChannel(this.channel.id));
    if (!input.token && !existing) throw new ValidationError("Paste the bot token from @BotFather");
    const account = input.token ? await this.reportFailure(this.channel.identify(input.token)) : existing!;
    const saved: AlertChannelEntity = {
      channel: this.channel.id, accountId: account.accountId, accountName: account.accountName, publicUrl: input.publicUrl,
      credentialCiphertext: input.token ? this.secrets.encrypt(input.token) : existing!.credentialCiphertext, updatedAt: this.now().toISOString(),
    };
    await this.unitOfWork.run(async ({ alerts }) => {
      // A different bot cannot write to people who never started it, so they have to connect again.
      if (existing && existing.accountId !== saved.accountId) await alerts.deleteChannel(this.channel.id);
      await alerts.saveChannel(saved);
    });
    return this.info(saved);
  }

  async removeChannel(context: RequestContext) {
    this.admin(context);
    await this.unitOfWork.run(({ alerts }) => alerts.deleteChannel(this.channel.id));
  }

  async deliveries(context: RequestContext): Promise<AlertDelivery[]> {
    this.admin(context);
    return this.unitOfWork.run(({ alerts }) => alerts.listDeliveries(50));
  }

  /** Finish connecting whoever the code was made for. Returns null if the code is unknown, used or expired. */
  async connect(link: AlertLink): Promise<{ userName: string } | null> {
    const now = this.now().toISOString();
    const found = await this.unitOfWork.run(async (repositories) => {
      const subscription = await repositories.alerts.findSubscriptionByLinkCode(this.channel.id, hashCode(link.code), now);
      const user = subscription && await repositories.users.findById(subscription.userId);
      return user?.kind === "HUMAN" && !user.deactivatedAt ? { subscription: subscription!, user } : null;
    });
    if (!found) return null;
    const connected = await this.save({ actor: { userId: found.user.id, kind: found.user.kind, role: found.user.role, tokenScopes: null } }, {
      ...found.subscription, enabled: true, destination: link.destination, destinationLabel: link.label, linkCodeHash: null, linkExpiresAt: null,
    }, hashCode(link.code));
    return connected ? { userName: found.user.name } : null;
  }

  /** Save, and start from a clean slate: whatever is already waiting is known, not new. */
  private async save(context: RequestContext, subscription: AlertSubscriptionEntity, codeHash?: string) {
    const waiting = subscription.enabled ? await this.inbox.list(context) : [];
    return this.unitOfWork.run(async ({ alerts }: RepositorySet) => {
      const now = this.now().toISOString();
      const updated = { ...subscription, updatedAt: now };
      if (codeHash && !await alerts.consumeLink(updated, codeHash)) return false;
      await alerts.closeItems(subscription.userId, this.channel.id, now);
      for (const item of waiting) await alerts.openItem({ id: randomUUID(), userId: subscription.userId, channel: this.channel.id, itemId: item.id, itemType: item.type, taskId: item.taskId, phaseId: item.phase?.id ?? null, alert: false, now });
      if (!codeHash) await alerts.saveSubscription(updated);
      return true;
    });
  }

  private person(context: RequestContext) {
    if (context.actor.kind !== "HUMAN") throw new ForbiddenError("Alerts are only for people");
    return context.actor.userId;
  }

  private admin(context: RequestContext) {
    if (context.actor.kind !== "HUMAN" || context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access is required to manage alerts");
  }

  private required(channel: AlertChannelEntity | null) {
    if (!channel) throw new ValidationError("An administrator has not set up Telegram yet");
    return channel;
  }

  private info(channel: AlertChannelEntity | null): AlertChannelInfo | null {
    return channel && { channel: channel.channel, accountName: channel.accountName, publicUrl: channel.publicUrl };
  }

  private async reportFailure<T>(work: Promise<T>) {
    try { return await work; }
    catch (error) { throw error instanceof AlertSendError ? new ValidationError(error.message) : error; }
  }
}
