import { randomUUID } from "node:crypto";
import { AlertConversation, type AlertResponse } from "./alert-conversation.js";
import { AlertApplicationService, AlertSendError, type AlertChannel, type AlertIncoming } from "./alert-service.js";
import type { AlertChannelEntity } from "./models.js";
import type { UnitOfWork } from "./repositories.js";

const POLL_INTERVAL_MS = 3_000;
const MAX_WAIT_MS = 60_000;
/** Longer than handling one message can take. It is renewed before each one. */
const LEASE_MS = 60_000;

type Options = { now?: () => Date; logger?: { warn?: (details: Record<string, unknown>, message: string) => void } };

/**
 * Reads what people send to the bot and responds. Telegram hands each message out once and allows one
 * reader per bot, so a lease in the database picks one server. If that server stops in the middle, the
 * next one may see a message again, which is harmless: codes and answers count only once.
 */
export class AlertReader {
  private readonly holder = randomUUID();
  private readonly conversation: AlertConversation;
  private readonly now: () => Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private readonly outbound = new Map<string, Promise<void>>();
  private stopping = false;
  /** Undefined while the stored error may be another server's. */
  private lastError: string | null | undefined;
  private failure: { credential: string; count: number; retryAt: number } | null = null;

  constructor(private readonly unitOfWork: UnitOfWork, private readonly channel: AlertChannel, private readonly decrypt: (ciphertext: string) => string, private readonly options: Options = {}) {
    this.now = options.now ?? (() => new Date());
    const service = new AlertApplicationService(unitOfWork, channel, { encrypt: () => { throw new Error("The reader does not store credentials"); }, decrypt }, this.now);
    this.conversation = new AlertConversation(unitOfWork, (link) => service.connect(link));
  }

  start() {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
    await Promise.all(this.outbound.values());
    // Lets another server, or this one after a restart, continue at once.
    await this.unitOfWork.run(({ alerts }) => alerts.releaseReader(this.channel.id, this.holder)).catch(() => undefined);
  }

  tick(): Promise<void> {
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }

  private async run() {
    try {
      const account = await this.unitOfWork.run(({ alerts }) => alerts.findChannel(this.channel.id));
      if (!account) return;
      // A newly saved token is tried at once.
      if (this.failure?.credential !== account.credentialCiphertext) this.failure = null;
      if (this.failure && this.now().getTime() < this.failure.retryAt) return;
      if (!(await this.hold())) { this.lastError = undefined; return; }
      try {
        await this.readAll(account);
        this.failure = null;
        await this.report(null);
      } catch (error) {
        if (!(error instanceof AlertSendError)) throw error;
        const count = (this.failure?.count ?? 0) + 1;
        const wait = Math.max(error.retryAfterMs, Math.min(MAX_WAIT_MS, POLL_INTERVAL_MS * 2 ** (count - 1)));
        this.failure = { credential: account.credentialCiphertext, count, retryAt: this.now().getTime() + wait };
        await this.report(error.message);
      }
    } catch {
      // The cause may carry the credential, so it is not logged.
      this.options.logger?.warn?.({}, "Could not check for messages to the alert bot");
    }
  }

  private async readAll(account: AlertChannelEntity) {
    const credential = this.decrypt(account.credentialCiphertext);
    let cursor: string | null = null;
    while (await this.hold()) {
      const updates = await this.channel.read(credential, cursor);
      // Reading from the cursor dropped the messages already handled, so it is safe to stop here.
      if (!updates.length || this.stopping) return;
      for (const update of updates) {
        if (!(await this.hold())) return;
        if (update.message) await this.handle(credential, account, update.message);
        cursor = update.cursor;
        if (this.stopping) break;
      }
    }
  }

  /** Never throws: one message must not keep everyone else's from being read. */
  private async handle(credential: string, account: AlertChannelEntity, message: AlertIncoming) {
    let response: AlertResponse;
    try { response = await this.conversation.respond(account, message); }
    catch {
      this.options.logger?.warn?.({}, "Could not handle a message to the alert bot");
      response = { text: "Something went wrong in TaskForge. Open it to check, then try again." };
    }
    // Commit in update order before advancing the cursor. Only Telegram I/O runs independently.
    const chat = message.destination;
    const previous = this.outbound.get(chat) ?? Promise.resolve();
    const pending = previous.then(() => this.reply(credential, message, response))
      .catch(() => { this.options.logger?.warn?.({}, "Could not reply to the alert chat"); })
      .finally(() => { if (this.outbound.get(chat) === pending) this.outbound.delete(chat); });
    this.outbound.set(chat, pending);
  }

  private async reply(credential: string, message: AlertIncoming, response: AlertResponse) {
    if (message.type === "ACTION") {
      await this.attempt(this.channel.confirmAction(credential, message.actionId));
      if (response.settled) await this.attempt(this.channel.removeActions(credential, message.destination, message.alertId));
    }
    await this.attempt(this.channel.send(credential, message.destination, response.text, { replyTo: message.messageId }));
  }

  private async attempt(work: Promise<unknown>) {
    try { await work; }
    catch (error) { this.options.logger?.warn?.({ reason: error instanceof AlertSendError ? error.message : "Unknown" }, "Could not respond to a message to the alert bot"); }
  }

  private hold() {
    const now = this.now();
    return this.unitOfWork.run(({ alerts }) => alerts.holdReader(this.channel.id, this.holder, now.toISOString(), new Date(now.getTime() + LEASE_MS).toISOString()));
  }

  /** Shown in Settings. Stored and logged only when it changes. */
  private async report(error: string | null) {
    if (error === this.lastError) return;
    await this.unitOfWork.run(({ alerts }) => alerts.saveReaderError(this.channel.id, this.holder, error));
    if (error) this.options.logger?.warn?.({ reason: error }, "Could not read messages to the alert bot");
    this.lastError = error;
  }
}
