import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { inviteCreateSchema } from "@taskforge/contracts";
import { AccountApplicationService } from "../application/account-service.js";
import type { RequestContext, TokenScope } from "../application/context.js";
import { db } from "../db/database.js";
import { createUnitOfWork } from "../infrastructure/database.js";
import { createJwt, hashToken } from "../lib/auth.js";
import { rateLimited } from "../lib/rate-limit.js";
import { audited, recordSecurityAudit } from "../lib/security-audit.js";

type Params = { id: string };

export const accountService = new AccountApplicationService(
  createUnitOfWork(db),
  { compare: bcrypt.compare, hash: (password) => bcrypt.hash(password, 12) },
  { issue: createJwt },
  { create: () => randomBytes(32).toString("base64url"), hash: hashToken },
);
const context = ({ authUser }: FastifyRequest): RequestContext => ({ actor: { userId: authUser.id, kind: authUser.kind, role: authUser.role, name: authUser.name, tokenScopes: (authUser.tokenScopes ?? null) as TokenScope[] | null } });

export async function peopleRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);

  /** Every use counts toward the limit, not only failures, and every outcome is audited. */
  const action = <P extends { Params?: unknown; Body?: unknown }, T>(name: string, work: (request: FastifyRequest<P>) => Promise<T>, account: (result: T) => string | null | undefined, status = 200) =>
    async (request: FastifyRequest<P>, reply: import("fastify").FastifyReply) => {
      const event = { action: name, ip: request.ip, userId: request.authUser.id };
      const key = `people:${request.authUser.id}`;
      if (rateLimited(reply, app.securityRateLimiter.check(key))) { await recordSecurityAudit({ ...event, outcome: "throttled" }); return reply; }
      app.securityRateLimiter.failure(key);
      const result = await audited(event, () => work(request), (value) => ({ account: account(value) }));
      return reply.code(status).send(status === 204 ? undefined : result);
    };

  app.get("/links", { schema: { tags: ["People"], summary: "List unused invite and reset links (administrators)" } }, async (request) => ({ links: await accountService.listLinks(context(request)) }));
  app.post("/invites", { schema: { tags: ["People"], summary: "Create a single-use invite link (administrators)" } }, action("invite_created", (request) => accountService.invite(context(request), inviteCreateSchema.parse(request.body)), ({ link }) => link.email, 201));
  app.post<{ Params: Params }>("/:id/reset-link", { schema: { tags: ["People"], summary: "Create a single-use password reset link (administrators)" } }, action<{ Params: Params }, Awaited<ReturnType<typeof accountService.createResetLink>>>("reset_link_created", (request) => accountService.createResetLink(context(request), request.params.id), ({ link }) => link.email, 201));
  app.delete<{ Params: Params }>("/links/:id", { schema: { tags: ["People"], summary: "Revoke an unused link (administrators)" } }, action<{ Params: Params }, Awaited<ReturnType<typeof accountService.revokeLink>>>("account_link_revoked", (request) => accountService.revokeLink(context(request), request.params.id), (link) => link.email, 204));
  app.post<{ Params: Params }>("/:id/deactivate", { schema: { tags: ["People"], summary: "End a person's access and keep their history (administrators)" } }, action<{ Params: Params }, { user: Awaited<ReturnType<typeof accountService.deactivate>> }>("person_deactivated", async (request) => ({ user: await accountService.deactivate(context(request), request.params.id) }), ({ user }) => user.email));
  app.post<{ Params: Params }>("/:id/reactivate", { schema: { tags: ["People"], summary: "Let a deactivated person sign in again (administrators)" } }, action<{ Params: Params }, { user: Awaited<ReturnType<typeof accountService.reactivate>> }>("person_reactivated", async (request) => ({ user: await accountService.reactivate(context(request), request.params.id) }), ({ user }) => user.email));
}
