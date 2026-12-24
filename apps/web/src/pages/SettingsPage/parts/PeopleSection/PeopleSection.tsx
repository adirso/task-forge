import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { AccountLink, CreatedAccountLink, User, UserRole } from "@taskforge/contracts";
import { Check, Copy, KeyRound, UserCheck, UserMinus, UserPlus } from "lucide-react";
import { Avatar } from "../../../../components/Avatar";
import { opensOnlyHere } from "../../../../lib/alerts";
import { api } from "../../../../lib/api";
import { copyText } from "../../../../lib/clipboard";
import type { PeopleSectionProps } from "./types";
import styles from "./PeopleSection.module.css";

const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const roleLabel = (role: UserRole | null) => role === "ADMIN" ? "Administrator" : "Member";

export function PeopleSection({ currentUserId, people, onChanged, onSuccess, onError }: PeopleSectionProps) {
  const [links, setLinks] = useState<AccountLink[]>([]);
  const [created, setCreated] = useState<CreatedAccountLink | null>(null);
  const [copied, setCopied] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<UserRole>("MEMBER");
  const [busy, setBusy] = useState(false);
  const createdBox = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    const [pending] = await Promise.all([api.accountLinks(), onChanged()]);
    setLinks(pending.links);
  }, [onChanged]);

  useEffect(() => { refresh().catch((error) => onError(errorText(error, "Could not load people"))); }, [refresh, onError]);
  // A reset link is asked for further down the page than where it appears.
  useEffect(() => { createdBox.current?.scrollIntoView({ block: "nearest" }); }, [created]);

  async function run(work: () => Promise<unknown>, done: string, fallback: string) {
    onError("");
    setBusy(true);
    try { await work(); await refresh(); onSuccess(done); } catch (error) { onError(errorText(error, fallback)); } finally { setBusy(false); }
  }

  function show(result: CreatedAccountLink) { setCreated(result); setCopied(false); }

  function invite(event: FormEvent) {
    event.preventDefault();
    void run(async () => { show(await api.invitePerson({ email, role })); setEmail(""); setRole("MEMBER"); }, "Invite link created", "Could not create the invite");
  }

  const reset = (person: User) => run(async () => show(await api.createResetLink(person.id)), "Reset link created", "Could not create the reset link");
  const revoke = (link: AccountLink) => run(async () => { await api.revokeAccountLink(link.id); if (created?.link.id === link.id) setCreated(null); }, "Link revoked", "Could not revoke the link");

  function setActive(person: User, active: boolean) {
    if (!active && !window.confirm(`Deactivate ${person.name}? They are signed out everywhere and their API tokens stop working. Their work and history stay.`)) return;
    void run(async () => { await api.setPersonActive(person.id, active); setCreated(null); }, active ? "Person reactivated" : "Person deactivated", "Could not change this person");
  }

  const url = created ? window.location.origin + created.path : "";
  async function copy() {
    try { await copyText(url); setCopied(true); } catch { onError("Could not copy the link. Select and copy it manually."); }
  }

  return (
    <div className={styles.stack}>
      <section className={styles.card} aria-labelledby="invite-person">
        <div className={styles.heading}>
          <h2 id="invite-person">Invite a person</h2>
          <p>Create a link and send it to them yourself. It works once, for 7 days. Then add them to projects from each project&apos;s members.</p>
        </div>
        <form className={styles.form} onSubmit={invite} aria-label="Invite a person">
          <label>Email address<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="off" /></label>
          <label className={styles.role}>Role<select value={role} onChange={(event) => setRole(event.target.value as UserRole)}><option value="MEMBER">Member</option><option value="ADMIN">Administrator</option></select></label>
          <button type="submit" className="button button-primary" disabled={busy}><UserPlus /> Create invite link</button>
        </form>
        {created && (
          <div ref={createdBox} className={styles.created} role="status">
            <strong>{created.link.kind === "INVITE" ? "Invite" : "Password reset"} link for {created.link.email}</strong>
            <div><code>{url}</code><button type="button" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy"}</button></div>
            <small>Copy it now; it is not shown again. Anyone with this link can use it, so send it privately.</small>
            {opensOnlyHere(window.location.origin) && <small className={styles.warning}>This address opens only on this computer. For someone else, open TaskForge at its network address and create the link there.</small>}
          </div>
        )}
      </section>

      {links.length > 0 && (
        <section className={styles.card} aria-labelledby="unused-links">
          <div className={styles.heading}><h2 id="unused-links">Unused links</h2><p>Revoke a link if it went to the wrong person.</p></div>
          <ul className={styles.list}>
            {links.map((link) => (
              <li key={link.id}>
                <span><strong>{link.email}</strong><small>{link.kind === "INVITE" ? `Invite · ${roleLabel(link.role)}` : "Password reset"} · by {link.createdByName} · expires {new Date(link.expiresAt).toLocaleString()}</small></span>
                <button type="button" className="button button-secondary" disabled={busy} aria-label={`Revoke the link for ${link.email}`} onClick={() => void revoke(link)}>Revoke</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className={styles.card} aria-labelledby="people-list">
        <div className={styles.heading}><h2 id="people-list">People</h2><p>Deactivating ends someone&apos;s access and keeps their work and history.</p></div>
        <ul className={styles.list}>
          {people.map((person) => (
            <li key={person.id} className={person.deactivatedAt ? styles.inactive : undefined} aria-label={person.name}>
              <Avatar user={person} size="md" />
              <span><strong>{person.name}{person.id === currentUserId ? " (you)" : ""}</strong><small>{person.email} · {roleLabel(person.role)}{person.deactivatedAt ? " · Deactivated" : ""}</small></span>
              {person.id !== currentUserId && (
                <div className={styles.actions}>
                  {person.deactivatedAt
                    ? <button type="button" className="button button-secondary" disabled={busy} onClick={() => setActive(person, true)}><UserCheck /> Reactivate</button>
                    : <>
                      <button type="button" className="button button-secondary" disabled={busy} onClick={() => void reset(person)}><KeyRound /> Reset link</button>
                      <button type="button" className="button button-secondary" disabled={busy} onClick={() => setActive(person, false)}><UserMinus /> Deactivate</button>
                    </>}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
