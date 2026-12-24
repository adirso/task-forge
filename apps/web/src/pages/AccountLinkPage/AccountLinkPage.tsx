import { useEffect, useState, type FormEvent } from "react";
import type { AccountLinkDetails } from "@taskforge/contracts";
import { Layers3 } from "lucide-react";
import { api } from "../../lib/api";
import type { AccountLinkPageProps } from "./types";
import styles from "./AccountLinkPage.module.css";

const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

export function AccountLinkPage({ token, onDone, onSignedIn }: AccountLinkPageProps) {
  const [details, setDetails] = useState<AccountLinkDetails | null>(null);
  const [linkError, setLinkError] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [repeated, setRepeated] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.checkAccountLink(token)
      .then((result) => { if (!cancelled) setDetails(result); })
      .catch((err) => { if (!cancelled) setLinkError(errorText(err, "Could not open this link")); });
    return () => { cancelled = true; };
  }, [token]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (password !== repeated) { setError("The passwords do not match"); return; }
    setError("");
    setBusy(true);
    try { onSignedIn(await api.acceptAccountLink({ token, password, ...(invite ? { name } : {}) })); }
    catch (err) { setError(errorText(err, "Could not save your password")); setBusy(false); }
  }

  const invite = details?.kind === "INVITE";
  return (
    <main className={styles.page}>
      <form className={styles.card} onSubmit={submit}>
        <div className={styles.brand}><span className="brand-mark"><Layers3 /></span>TaskForge</div>
        {linkError ? (
          <>
            <h1>This link cannot be used</h1>
            <p role="alert">{linkError}</p>
            <button type="button" className="button button-secondary" onClick={onDone}>Go to TaskForge</button>
          </>
        ) : !details ? <p role="status">Checking your link…</p> : (
          <>
            <h1>{invite ? "Join TaskForge" : "Choose a new password"}</h1>
            <p>{invite ? "Set up your account for" : "You will be signed out everywhere else. Account:"} <strong>{details.email}</strong></p>
            <input type="email" value={details.email} autoComplete="username" readOnly hidden />
            {invite && <label>Your name<input value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" minLength={2} maxLength={120} required autoFocus /></label>}
            <label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={12} placeholder="At least 12 characters" required /></label>
            <label>Repeat password<input type="password" value={repeated} onChange={(event) => setRepeated(event.target.value)} autoComplete="new-password" required /></label>
            {error && <div className="form-error" role="alert">{error}</div>}
            <button type="submit" className="button button-primary" disabled={busy}>{busy ? "Saving…" : invite ? "Create account" : "Save password"}</button>
          </>
        )}
      </form>
    </main>
  );
}
