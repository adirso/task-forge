import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AlertChannelInfo, AlertDelivery, AlertPreferences } from "@taskforge/contracts";
import { ExternalLink, RefreshCw, Send, Unplug } from "lucide-react";
import { alertTitle, describeAlertDelivery, opensOnlyHere } from "../../../../lib/alerts";
import { api } from "../../../../lib/api";
import type { AlertsSectionProps } from "./types";
import styles from "./AlertsSection.module.css";

const CHECK_INTERVAL_MS = 3_000;

const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

export function AlertsSection({ isAdmin, onSuccess, onError }: AlertsSectionProps) {
  const [alerts, setAlerts] = useState<AlertPreferences | null>(null);
  const [channel, setChannel] = useState<AlertChannelInfo | null>(null);
  const [deliveries, setDeliveries] = useState<AlertDelivery[]>([]);
  const [link, setLink] = useState<{ url: string; expiresAt: string } | null>(null);
  const [token, setToken] = useState("");
  const [publicUrl, setPublicUrl] = useState(window.location.origin);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");

  const load = useCallback(async () => {
    try {
      setAlerts((await api.alerts()).alerts);
      if (isAdmin) {
        const [saved, recent] = await Promise.all([api.alertChannel(), api.alertDeliveries()]);
        setChannel(saved.channel);
        if (saved.channel) setPublicUrl(saved.channel.publicUrl);
        setDeliveries(recent.deliveries);
      }
      setLoadError("");
    } catch (error) { setLoadError(errorText(error, "Could not load alert settings")); }
  }, [isAdmin]);

  useEffect(() => { void load(); }, [load]);

  // TaskForge connects the person as soon as they press Start, so this page only has to notice.
  useEffect(() => {
    if (!link) return;
    let active = true;
    const timer = window.setInterval(() => void (async () => {
      const current = await api.alerts().catch(() => null);
      if (!active) return;
      if (current) setAlerts(current.alerts);
      if (current?.alerts.connected) { setLink(null); onSuccess("Telegram connected"); }
      else if (Date.now() > Date.parse(link.expiresAt)) { setLink(null); onError("The Telegram link expired. Choose Connect Telegram to get a new one."); }
    })(), CHECK_INTERVAL_MS);
    return () => { active = false; window.clearInterval(timer); };
  }, [link, onSuccess, onError]);

  async function run(work: () => Promise<void>, fallback: string) {
    onError("");
    setBusy(true);
    try { await work(); } catch (error) { onError(errorText(error, fallback)); } finally { setBusy(false); }
  }

  const connect = () => run(async () => setLink(await api.startAlertLink()), "Could not start connecting");
  const toggle = (enabled: boolean) => run(async () => { setAlerts((await api.setAlertsEnabled(enabled)).alerts); onSuccess(enabled ? "Alerts turned on" : "Alerts turned off"); }, "Could not change alerts");
  const test = () => run(async () => { await api.sendTestAlert(); onSuccess("Test alert sent"); }, "Could not send the test alert");
  const disconnect = () => run(async () => { setAlerts((await api.disconnectAlerts()).alerts); onSuccess("Telegram disconnected"); }, "Could not disconnect");

  function saveChannel(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      await api.saveAlertChannel({ publicUrl, ...(token ? { token } : {}) });
      setToken("");
      setLink(null);
      await load();
      onSuccess("Telegram bot saved");
    }, "Could not save the bot");
  }

  function removeChannel() {
    if (!window.confirm("Remove the Telegram bot? Everyone is disconnected and stops getting alerts.")) return;
    void run(async () => { await api.removeAlertChannel(); setLink(null); await load(); onSuccess("Telegram bot removed"); }, "Could not remove the bot");
  }

  return (
    <div className={styles.stack}>
      <section className={styles.card} aria-labelledby="my-alerts">
        <div className={styles.heading}>
          <h2 id="my-alerts">Telegram alerts</h2>
          <p>Get a message when something new needs you: agent questions, plans, decisions, and failed runs.{isAdmin && " Administrators also hear about failed scheduled backups."} It works with TaskForge closed.</p>
        </div>
        <div className={styles.body}>
          {loadError && <p className="form-error" role="alert">{loadError}</p>}
          {alerts && !alerts.available && <p className={styles.hint}>{isAdmin ? "Set up a Telegram bot below first." : "An administrator has not set up Telegram yet."}</p>}
          {alerts?.available && !alerts.connected && !link && (
            <button type="button" className="button button-primary" disabled={busy} onClick={() => void connect()}><Send /> Connect Telegram</button>
          )}
          {alerts?.available && !alerts.connected && link && (
            <div className={styles.linking}>
              <p>Open the bot and press <strong>Start</strong>. It replies when you are connected. The link works for 15 minutes.</p>
              <a className="button button-primary" href={link.url} target="_blank" rel="noreferrer"><ExternalLink /> Open @{alerts.accountName}</a>
              <p className={styles.hint} role="status">Waiting for you to press Start…</p>
            </div>
          )}
          {alerts?.available && alerts.readError && <p className={styles.problem} role="status">Connecting and answering from Telegram do not work right now: {alerts.readError}</p>}
          {alerts?.available && alerts.connected && (
            <>
              <label className={styles.toggle}>
                <input type="checkbox" checked={alerts.enabled} disabled={busy} onChange={(event) => void toggle(event.target.checked)} />
                <span><strong>Send me alerts</strong><small>Connected as {alerts.destinationLabel}. Items already waiting when you turn this on are not sent.</small></span>
              </label>
              {alerts.lastError && <p className={styles.problem} role="status">Your latest alert has not arrived: {alerts.lastError}</p>}
              <div className={styles.actions}>
                <button type="button" className="button button-secondary" disabled={busy} onClick={() => void test()}><Send /> Send a test</button>
                <button type="button" className="button button-secondary" disabled={busy} onClick={() => void disconnect()}><Unplug /> Disconnect</button>
              </div>
            </>
          )}
          <p className={styles.hint}>Messages contain the reason, task title, and a link, or a short summary when a phase is complete. Questions, plans, and errors stay in TaskForge. To answer an agent, reply to its alert. Your answer passes through Telegram.</p>
        </div>
      </section>

      {isAdmin && alerts && (
        <section className={styles.card} aria-labelledby="alert-bot">
          <div className={styles.heading}>
            <h2 id="alert-bot">Telegram bot</h2>
            <p>{channel ? `TaskForge sends alerts as @${channel.accountName}.` : "In Telegram, message @BotFather, send /newbot, and paste the token it gives you. Use a bot made only for TaskForge."}</p>
          </div>
          <form className={styles.body} onSubmit={saveChannel} aria-label="Telegram bot">
            <label className={styles.field}>Bot token<input type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder={channel ? "Leave empty to keep the saved token" : "123456789:AA…"} required={!channel} autoComplete="off" /></label>
            <label className={styles.field}>TaskForge address for links<input type="url" value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} required /></label>
            {opensOnlyHere(publicUrl) && <p className={styles.problem} role="status">This address opens only on this computer. Use its network address so links work on a phone.</p>}
            <div className={styles.actions}>
              <button type="submit" className="button button-primary" disabled={busy}>Save bot</button>
              {channel && <button type="button" className="button button-secondary" disabled={busy} onClick={removeChannel}>Remove bot</button>}
            </div>
          </form>
        </section>
      )}

      {isAdmin && channel && (
        <section className={styles.card} aria-labelledby="recent-alerts">
          <div className={`${styles.heading} ${styles.headingRow}`}>
            <div><h2 id="recent-alerts">Recent alerts</h2><p>The last 50 alerts for everyone, including failures.</p></div>
            <button type="button" className="button button-secondary" onClick={() => void load()}><RefreshCw /> Refresh</button>
          </div>
          {deliveries.length ? (
            <ul className={styles.deliveries}>
              {deliveries.map((delivery) => (
                <li key={delivery.id}>
                  <strong>{alertTitle(delivery)}</strong>
                  <small>{delivery.userName} · {new Date(delivery.createdAt).toLocaleString()}</small>
                  <span className={delivery.status === "FAILED" ? styles.failed : undefined}>{describeAlertDelivery(delivery)}</span>
                </li>
              ))}
            </ul>
          ) : <p className={`${styles.hint} ${styles.body}`}>No alerts yet.</p>}
        </section>
      )}
    </div>
  );
}
