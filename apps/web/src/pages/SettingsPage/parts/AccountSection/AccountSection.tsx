import { useState, type FormEvent } from "react";
import { Avatar } from "../../../../components/Avatar";
import { api } from "../../../../lib/api";
import type { AccountSectionProps } from "./types";
import styles from "./AccountSection.module.css";

export function AccountSection({ user, name, email, onNameChange, onEmailChange, onSubmit, onSuccess, onError }: AccountSectionProps) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [saving, setSaving] = useState(false);

  async function changePassword(event: FormEvent) {
    event.preventDefault();
    onError("");
    setSaving(true);
    try {
      const result = await api.changePassword({ currentPassword, newPassword });
      localStorage.setItem("taskforge_token", result.token);
      setCurrentPassword("");
      setNewPassword("");
      onSuccess("Password changed");
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not change password");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.stack}>
      <div className={styles.root}>
        <div className={styles.heading}>
          <h2>Account details</h2>
          <p>These details identify you to project members and agents.</p>
        </div>
        <form className={styles.form} onSubmit={onSubmit}>
          <div className={styles.summary}>
            <Avatar user={user} size="lg" />
            <span><strong>{user.name}</strong><small>{user.role.toLowerCase()} · human account</small></span>
          </div>
          <label>Full name<input value={name} onChange={(event) => onNameChange(event.target.value)} required /></label>
          <label>Email address<input type="email" value={email} onChange={(event) => onEmailChange(event.target.value)} required /></label>
          <div><button type="submit" className="button button-primary">Save changes</button></div>
        </form>
      </div>
      <div className={styles.root}>
        <div className={styles.heading}>
          <h2>Password</h2>
          <p>Changing it signs you out everywhere except here.</p>
        </div>
        <form className={styles.form} onSubmit={changePassword} aria-label="Change password">
          <input type="email" value={user.email ?? ""} autoComplete="username" readOnly hidden />
          <label>Current password<input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" required /></label>
          <label>New password<input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} autoComplete="new-password" minLength={12} placeholder="At least 12 characters" required /></label>
          <div><button type="submit" className="button button-primary" disabled={saving}>Change password</button></div>
        </form>
      </div>
    </div>
  );
}
