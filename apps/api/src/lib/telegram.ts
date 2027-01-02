import { AlertSendError, type AlertAction, type AlertChannel, type AlertIncoming } from "../application/alert-service.js";

const API = "https://api.telegram.org";
const TIMEOUT_MS = 10_000;

type TelegramUser = { username?: string; first_name?: string };
type TelegramMessage = { message_id: number; text?: string; chat?: { id: number; type: string }; from?: TelegramUser; reply_to_message?: { message_id: number } };
type TelegramUpdate = { update_id: number; message?: TelegramMessage; callback_query?: { id: string; data?: string; from?: TelegramUser; message?: TelegramMessage } };

/** Only private chats count: a group would show one person's alerts to everyone in it, and let them answer. */
function toIncoming({ message: sent, callback_query: press }: TelegramUpdate): AlertIncoming | null {
  const message = press ? press.message : sent;
  if (message?.chat?.type !== "private") return null;
  const from = press ? press.from : message.from;
  const base = { destination: String(message.chat.id), label: (from?.username ? `@${from.username}` : from?.first_name ?? "Telegram").slice(0, 120), messageId: String(message.message_id) };
  if (press) return { ...base, type: "ACTION", alertId: base.messageId, action: press.data ?? "", actionId: press.id };
  if (/^\/start(\s|$)/.test(message.text ?? "")) return { ...base, type: "START", code: /^\/start\s+([A-Za-z0-9_-]+)\s*$/.exec(message.text!)?.[1] ?? null };
  if (/^\/(pause|resume|confirm)(\s|$)/i.test(message.text ?? "")) return { ...base, type: "OTHER", command: message.text };
  if (message.reply_to_message) return { ...base, type: "REPLY", alertId: String(message.reply_to_message.message_id), text: message.text ?? null };
  return { ...base, type: "OTHER" };
}

/**
 * Sends alerts through a Telegram bot. The token is part of every request address, so nothing from
 * a failed request (address, response text or error) may leave this class: only fixed messages do.
 */
export class TelegramChannel implements AlertChannel {
  readonly id = "TELEGRAM";
  constructor(private readonly request: typeof fetch = fetch) {}

  async identify(token: string) {
    const bot = await this.call<{ id: number; username: string }>(token, "getMe");
    return { accountId: String(bot.id), accountName: bot.username };
  }

  linkUrl(accountName: string, code: string) { return `https://t.me/${encodeURIComponent(accountName)}?start=${code}`; }

  async read(token: string, cursor: string | null) {
    // Asking from an offset tells Telegram to drop everything before it.
    const updates = await this.call<TelegramUpdate[]>(token, "getUpdates", { timeout: 0, allowed_updates: ["message", "callback_query"], ...(cursor === null ? {} : { offset: Number(cursor) + 1 }) });
    return updates.map((update) => ({ cursor: String(update.update_id), message: toIncoming(update) }));
  }

  async send(token: string, destination: string, text: string, { replyTo, actions }: { replyTo?: string; actions?: AlertAction[] } = {}) {
    // Plain text: no markup to escape, and Telegram still makes the address tappable.
    const sent = await this.call<{ message_id?: number } | undefined>(token, "sendMessage", {
      chat_id: destination, text, link_preview_options: { is_disabled: true },
      ...(replyTo ? { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } } : {}),
      ...(actions ? { reply_markup: { inline_keyboard: [actions.map(({ id, label }) => ({ text: label, callback_data: id }))] } } : {}),
    });
    return sent?.message_id === undefined ? null : String(sent.message_id);
  }

  async confirmAction(token: string, actionId: string) { await this.call(token, "answerCallbackQuery", { callback_query_id: actionId }); }

  async removeActions(token: string, destination: string, messageId: string) {
    await this.call(token, "editMessageReplyMarkup", { chat_id: destination, message_id: Number(messageId), reply_markup: { inline_keyboard: [] } });
  }

  private async call<T>(token: string, method: string, body: Record<string, unknown> = {}): Promise<T> {
    let status: number;
    let payload: { ok?: boolean; result?: T; parameters?: { retry_after?: number } } | null;
    try {
      const response = await this.request(`${API}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      status = response.status;
      payload = await response.json().catch(() => null) as typeof payload;
    } catch {
      throw new AlertSendError("Could not reach Telegram");
    }
    if (status === 200 && payload?.ok) return payload.result as T;
    if (status === 401 || status === 404) throw new AlertSendError("Telegram rejected the bot token", { permanent: true });
    if (status === 403) throw new AlertSendError("The bot was blocked or the chat was deleted. Disconnect, then connect again", { permanent: true });
    if (status === 409) throw new AlertSendError("Another app is reading this bot's messages. Use a bot made only for TaskForge", { permanent: true });
    if (status === 400) throw new AlertSendError("Telegram could not deliver to this chat", { permanent: true });
    if (status === 429) throw new AlertSendError("Telegram asked TaskForge to slow down", { retryAfterMs: Math.max(0, Number(payload?.parameters?.retry_after) || 0) * 1000 });
    throw new AlertSendError(`Telegram returned HTTP ${status}`);
  }
}
