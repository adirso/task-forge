import { useEffect, useState, type FormEvent } from "react";
import type { ApiTokenMetadata } from "@taskforge/contracts";
import { Check, Copy, KeyRound, Plug, Plus, Trash2 } from "lucide-react";
import { RevokeTokenConfirmModal } from "../../../../components/RevokeTokenConfirmModal";
import { api } from "../../../../lib/api";
import { copyText } from "../../../../lib/clipboard";
import type { IntegrationsSectionProps } from "./types";
import styles from "./IntegrationsSection.module.css";

const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

export function IntegrationsSection({ integrations, onCreated, onDeleted, onSuccess, onError }: IntegrationsSectionProps) {
  const [selectedId, setSelectedId] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [tokens, setTokens] = useState<ApiTokenMetadata[]>([]);
  const [tokensError, setTokensError] = useState("");
  const [tokenName, setTokenName] = useState("Read-only token");
  const [expiresInDays, setExpiresInDays] = useState("90");
  const [issuedToken, setIssuedToken] = useState("");
  const [copied, setCopied] = useState(false);
  const [pendingRevoke, setPendingRevoke] = useState<ApiTokenMetadata | null>(null);
  const [busy, setBusy] = useState(false);

  const selected = integrations.find((integration) => integration.id === selectedId) ?? integrations[0];
  const activeId = selected?.id;

  useEffect(() => {
    setTokens([]);
    setTokensError("");
    setIssuedToken("");
    if (!activeId) return;
    let cancelled = false;
    api.agentTokens(activeId)
      .then((result) => { if (!cancelled) setTokens(result.tokens); })
      .catch((error) => { if (!cancelled) setTokensError(errorText(error, "Could not load tokens")); });
    return () => { cancelled = true; };
  }, [activeId]);

  async function run(work: () => Promise<void>, fallback: string) {
    onError("");
    setBusy(true);
    try { await work(); } catch (error) { onError(errorText(error, fallback)); } finally { setBusy(false); }
  }

  function create(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const { user } = await api.createIntegration({ name });
      onCreated(user);
      setSelectedId(user.id);
      setName("");
      setShowForm(false);
      onSuccess("Integration created");
    }, "Could not create integration");
  }

  function issue(event: FormEvent) {
    event.preventDefault();
    if (!activeId) return;
    void run(async () => {
      const result = await api.createAgentToken(activeId, { name: tokenName, expiresInDays: expiresInDays ? Number(expiresInDays) : null });
      setIssuedToken(result.token);
      setCopied(false);
      setTokens((await api.agentTokens(activeId)).tokens);
      onSuccess("Token issued");
    }, "Could not issue token");
  }

  function revoke() {
    if (!pendingRevoke) return;
    const { id } = pendingRevoke;
    void run(async () => {
      await api.revokeAgentToken(id);
      setTokens((items) => items.map((token) => token.id === id ? { ...token, revokedAt: new Date().toISOString() } : token));
      setIssuedToken("");
      setPendingRevoke(null);
      onSuccess("Token revoked");
    }, "Could not revoke token");
  }

  function remove() {
    if (!selected || !window.confirm(`Delete ${selected.name}? Its tokens stop working immediately and it loses access to every project.`)) return;
    void run(async () => {
      await api.deleteAgent(selected.id);
      onDeleted(selected.id);
      onSuccess("Integration deleted");
    }, "Could not delete integration");
  }

  async function copy() {
    try { await copyText(issuedToken); setCopied(true); } catch { onError("Could not copy token. Select and copy it manually."); }
  }

  return (
    <div className={styles.root}>
      <div className={styles.heading}>
        <div>
          <h2>Integrations</h2>
          <p>Give another service read-only access to projects, phases, tasks, and task updates. It can never change anything.</p>
        </div>
        <button type="button" className="button button-secondary" aria-expanded={showForm} onClick={() => setShowForm((open) => !open)}><Plus /> {showForm ? "Close" : "New integration"}</button>
      </div>

      {showForm && (
        <form className={styles.form} onSubmit={create} aria-label="Create integration">
          <label>Name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="Reporting dashboard" minLength={2} maxLength={120} required autoComplete="off" /></label>
          <button type="submit" className="button button-primary" disabled={busy}>Create integration</button>
        </form>
      )}

      {!selected ? (
        <div className={styles.empty} role="status"><Plug /><strong>No integrations yet</strong><small>Create one for each service so you can revoke its access separately.</small></div>
      ) : (
        <div className={styles.manager}>
          <nav className={styles.picker} aria-label="Integrations">
            {integrations.map((integration) => (
              <button key={integration.id} type="button" className={integration.id === activeId ? styles.pickerActive : ""} aria-current={integration.id === activeId ? "true" : undefined} onClick={() => setSelectedId(integration.id)}><Plug /> <span>{integration.name}</span></button>
            ))}
          </nav>
          <section className={styles.detail}>
            <header>
              <h3>{selected.name}</h3>
              <button type="button" className="button button-secondary" disabled={busy} onClick={remove}><Trash2 /> Delete</button>
            </header>
            <p className={styles.hint}>It sees only the projects you add it to. Open a project&apos;s members to add or remove it. It can read every task update in those projects. Emails, attachments, and agent logs are never shared.</p>

            <form className={styles.form} onSubmit={issue} aria-label="Issue integration token">
              <label>Token name<input value={tokenName} onChange={(event) => setTokenName(event.target.value)} minLength={2} maxLength={120} required /></label>
              <label>Expires after
                <select value={expiresInDays} onChange={(event) => setExpiresInDays(event.target.value)}>
                  <option value="30">30 days</option>
                  <option value="90">90 days</option>
                  <option value="365">1 year</option>
                  <option value="">Never</option>
                </select>
              </label>
              <button type="submit" className="button button-primary" disabled={busy}><KeyRound /> Issue token</button>
            </form>

            {issuedToken && (
              <div className={`${styles.issued} issued-token`} role="status">
                <strong>Copy this token now</strong>
                <div><code>{issuedToken}</code><button type="button" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy"}</button></div>
              </div>
            )}

            <h4>Issued tokens</h4>
            {tokensError ? <p className="form-error" role="alert">{tokensError}</p> : tokens.length ? tokens.map((token) => (
              <article key={token.id} className={`${styles.token}${token.revokedAt ? ` ${styles.tokenRevoked}` : ""}`}>
                <KeyRound />
                <span>
                  <strong>{token.name}</strong>
                  <small>{token.revokedAt ? "Revoked" : `${token.lastUsedAt ? `Used ${new Date(token.lastUsedAt).toLocaleDateString()}` : "Never used"} · ${token.expiresAt ? `Expires ${new Date(token.expiresAt).toLocaleDateString()}` : "Never expires"}`}</small>
                </span>
                {!token.revokedAt && <button type="button" onClick={() => setPendingRevoke(token)} aria-label={`Revoke ${token.name}`} title="Revoke token"><Trash2 /></button>}
              </article>
            )) : <p className={styles.hint}>No tokens issued yet.</p>}
          </section>
        </div>
      )}
      {pendingRevoke && <RevokeTokenConfirmModal token={pendingRevoke} busy={busy} onClose={() => { if (!busy) setPendingRevoke(null); }} onConfirm={revoke} />}
    </div>
  );
}
