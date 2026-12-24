import { randomUUID } from "node:crypto";
import { db } from "../db/database.js";
import { rateLimited, type RateLimitDecision } from "./rate-limit.js";

/** Records only routing metadata; credentials and request bodies never enter the audit record. */
export async function recordSecurityAudit(input: { action: string; outcome: "success" | "failure" | "throttled"; ip: string; account?: string | null; userId?: string | null }) {
  await db.prepare("INSERT INTO security_audit_events (id, action, outcome, ip_address, account, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), input.action, input.outcome, input.ip, input.account ?? null, input.userId ?? null, new Date().toISOString());
}

type Audit = { action: string; ip: string; account?: string | null; userId?: string | null };

/** Run an account action and record how it ended. `details` adds what is known only after it succeeds. */
export async function audited<T>(event: Audit, work: () => Promise<T>, details: (result: T) => Partial<Audit> = () => ({})): Promise<T> {
  let result: T;
  try { result = await work(); } catch (error) { await recordSecurityAudit({ ...event, outcome: "failure" }); throw error; }
  await recordSecurityAudit({ ...event, ...details(result), outcome: "success" });
  return result;
}

/** Refuse a throttled request. The record is saved before the response, so it exists once the caller sees the refusal. */
export async function throttled(reply: Parameters<typeof rateLimited>[0], decision: RateLimitDecision, event: Audit) {
  if (decision.allowed) return false;
  await recordSecurityAudit({ ...event, outcome: "throttled" });
  return rateLimited(reply, decision);
}
