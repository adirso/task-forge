import { AlertSendError, type AlertChannel, type AlertLink } from "../application/alert-service.js";

const API = "https://api.telegram.org";
const TIMEOUT_MS = 10_000;

type TelegramUpdate = { update_id: number; message?: { text?: string; chat?: { id: number; type: string }; from?: { username?: string; first_name?: string } } };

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

  async collectLinks(token: string, handle: (links: AlertLink[]) => Promise<void>) {
    let offset: number | undefined;
    for (let batch = 0; batch < 10; batch += 1) {
      // Asking from `offset` tells Telegram to drop everything before it, so a batch is only dropped once handled.
      const updates = await this.call<TelegramUpdate[]>(token, "getUpdates", { timeout: 0, allowed_updates: ["message"], ...(offset === undefined ? {} : { offset }) });
      if (!updates.length) return;
      await handle(updates.flatMap(({ message }) => {
        const code = /^\/start ([A-Za-z0-9_-]+)$/.exec(message?.text ?? "")?.[1];
        // A group would show one person's alerts to everyone in it.
        if (!code || message?.chat?.type !== "private") return [];
        const label = message.from?.username ? `@${message.from.username}` : message.from?.first_name ?? "Telegram";
        return [{ code, destination: String(message.chat.id), label: label.slice(0, 120) }];
      }));
      offset = updates.at(-1)!.update_id + 1;
    }
  }

  async send(token: string, destination: string, text: string) {
    // Plain text: no markup to escape, and Telegram still makes the address tappable.
    await this.call(token, "sendMessage", { chat_id: destination, text, link_preview_options: { is_disabled: true } });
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
