import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import { accountLinkAcceptSchema, accountLinkSchema, loginSchema, passwordChangeSchema } from "@taskforge/contracts";
import { db } from "../db/database.js";
import { createUnitOfWork } from "../infrastructure/database.js";
import { AuthApplicationService } from "../application/auth-service.js";
import { accountService } from "./people.js";
import { createJwt } from "../lib/auth.js";
import { RateLimiter, rateLimited } from "../lib/rate-limit.js";
import { config } from "../config.js";
import { audited, recordSecurityAudit } from "../lib/security-audit.js";

const service = new AuthApplicationService(createUnitOfWork(db), { compare: bcrypt.compare }, { issue: createJwt });
const context = (request: { authUser: { id: string; kind: import("@taskforge/contracts").UserKind; role: "ADMIN" | "MEMBER"; name: string; tokenScopes: string[] | null } }) => ({ actor: { userId: request.authUser.id, kind: request.authUser.kind, role: request.authUser.role, name: request.authUser.name, tokenScopes: (request.authUser.tokenScopes ?? null) as import("../application/context.js").TokenScope[] | null } });

export async function authRoutes(app: FastifyInstance) {
  const loginLimiter = new RateLimiter(config.rateLimitWindowMs, config.loginRateLimitIp, config.rateLimitMaxBackoffMs);
  const accountLimiter = new RateLimiter(config.rateLimitWindowMs, config.loginRateLimitAccount, config.rateLimitMaxBackoffMs);
  app.post("/login", { schema: { tags: ["Auth"], summary: "Sign in as a human user" } }, async (request, reply) => {
    const body = loginSchema.parse(request.body);
    const ipKey = `login:ip:${request.ip}`;
    const accountKey = `login:account:${body.email.trim().toLowerCase()}`;
    const ipDecision = loginLimiter.check(ipKey);
    const accountDecision = accountLimiter.check(accountKey);
    const throttled = ipDecision.allowed ? accountDecision : ipDecision;
    if (!throttled.allowed) {
      // Persist the audit event before finalizing the response. This is important
      // for MySQL, where a response finalized before the pool write can otherwise
      // make the event unavailable to an immediately-following read.
      await recordSecurityAudit({ action: "login", outcome: "throttled", ip: request.ip, account: body.email.trim().toLowerCase() });
      return reply.code(429).header("Retry-After", String(throttled.retryAfterSeconds)).send({ error: "Too many requests. Try again later." });
    }
    try {
      const result = await service.authenticate(body);
      loginLimiter.success(ipKey); accountLimiter.success(accountKey);
      await recordSecurityAudit({ action: "login", outcome: "success", ip: request.ip, account: body.email.trim().toLowerCase(), userId: result.user.id });
      return result;
    } catch (error) {
      if (error instanceof Error && error.message === "Invalid email or password") {
        loginLimiter.failure(ipKey); accountLimiter.failure(accountKey);
        await recordSecurityAudit({ action: "login", outcome: "failure", ip: request.ip, account: body.email.trim().toLowerCase() });
        return reply.code(401).send({ error: "Invalid email or password" });
      }
      throw error;
    }
  });

  const linkLimiter = new RateLimiter(config.rateLimitWindowMs, config.loginRateLimitIp, config.rateLimitMaxBackoffMs);
  const passwordLimiter = new RateLimiter(config.rateLimitWindowMs, config.loginRateLimitAccount, config.rateLimitMaxBackoffMs);
  /** Limit wrong guesses. A correct one is not counted. */
  async function guarded<T>(limiter: RateLimiter, key: string, work: () => Promise<T>) {
    try { const result = await work(); limiter.success(key); return result; } catch (error) { limiter.failure(key); throw error; }
  }
  app.post("/links/check", { schema: { tags: ["Auth"], summary: "Read what an invite or reset link is for" } }, async (request, reply) => {
    const { token } = accountLinkSchema.parse(request.body);
    if (rateLimited(reply, linkLimiter.check(request.ip))) return reply;
    return guarded(linkLimiter, request.ip, () => accountService.describeLink(token));
  });
  app.post("/links/accept", { schema: { tags: ["Auth"], summary: "Set a password with an invite or reset link, and sign in" } }, async (request, reply) => {
    const input = accountLinkAcceptSchema.parse(request.body);
    if (rateLimited(reply, linkLimiter.check(request.ip))) { await recordSecurityAudit({ action: "account_link_used", outcome: "throttled", ip: request.ip }); return reply; }
    return audited({ action: "account_link_used", ip: request.ip }, () => guarded(linkLimiter, request.ip, () => accountService.acceptLink(input)), ({ user }) => ({ account: user.email, userId: user.id }));
  });
  app.post("/password", { preHandler: app.authenticate, schema: { tags: ["Auth"], summary: "Change your own password and end your other sessions" } }, async (request, reply) => {
    const input = passwordChangeSchema.parse(request.body);
    const { id: userId, email: account } = request.authUser;
    if (rateLimited(reply, passwordLimiter.check(userId))) { await recordSecurityAudit({ action: "password_changed", outcome: "throttled", ip: request.ip, account, userId }); return reply; }
    return audited({ action: "password_changed", ip: request.ip, account, userId }, () => guarded(passwordLimiter, userId, () => accountService.changePassword(context(request), input)));
  });
  app.get("/me", { preHandler: app.authenticate, schema: { tags: ["Auth"], summary: "Get the authenticated user" } }, async (request) => ({ user: await service.currentUser(context(request)) }));
}
