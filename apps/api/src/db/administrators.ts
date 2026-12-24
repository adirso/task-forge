import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import bcrypt from "bcryptjs";
import { db } from "./database.js";

/** Create a human administrator, or recover the one that already uses this email: new password, active, old sessions ended. */
export async function saveAdministrator({ email, password, name }: { email: string; password: string; name: string }) {
  const existing = await db.prepare("SELECT id, kind FROM users WHERE email = ?").get(email) as { id: string; kind: string } | undefined;
  if (existing && existing.kind !== "HUMAN") throw new Error("ADMIN_EMAIL already belongs to an agent or integration identity");

  const passwordHash = await bcrypt.hash(password, 12);
  if (existing) {
    await db.prepare("UPDATE users SET name = ?, password_hash = ?, role = 'ADMIN', session_version = session_version + 1, deactivated_at = NULL WHERE id = ?")
      .run(name, passwordHash, existing.id);
  } else {
    await db.prepare(`INSERT INTO users (id, email, name, password_hash, kind, role, avatar_url, created_at)
      VALUES (?, ?, ?, ?, 'HUMAN', 'ADMIN', NULL, ?)`)
      .run(randomUUID(), email, name, passwordHash, new Date().toISOString());
  }
  return existing ? "updated" as const : "created" as const;
}

/**
 * Give a new, empty workspace its first administrator with a random password, written to a private
 * file so it never reaches the logs. Does nothing once any person exists.
 */
export async function ensureFirstAdministrator({ email, passwordFile }: { email: string; passwordFile: string }) {
  if (await db.prepare("SELECT id FROM users WHERE kind = 'HUMAN' LIMIT 1").get()) return false;
  const password = randomBytes(18).toString("base64url");
  // Written first: if startup stops here, the next start replaces the file and still creates the account.
  fs.rmSync(passwordFile, { force: true });
  fs.writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
  await saveAdministrator({ email, password, name: "Administrator" });
  return true;
}
