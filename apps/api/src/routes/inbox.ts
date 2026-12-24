import type { FastifyInstance } from "fastify";
import { InboxApplicationService } from "../application/inbox-service.js";
import type { TokenScope } from "../application/context.js";
import { db } from "../db/database.js";
import { createUnitOfWork } from "../infrastructure/database.js";

const service = new InboxApplicationService(createUnitOfWork(db));
const context = (request: { authUser: { id: string; kind: import("@taskforge/contracts").UserKind; role: "ADMIN" | "MEMBER"; name: string; tokenScopes: string[] | null } }) => ({ actor: { userId: request.authUser.id, kind: request.authUser.kind, role: request.authUser.role, name: request.authUser.name, tokenScopes: (request.authUser.tokenScopes ?? null) as TokenScope[] | null } });

export async function inboxRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);
  app.get("/", { schema: { tags: ["Inbox"], summary: "List everything waiting on the current user" } }, async (request) => ({ items: await service.list(context(request)) }));
}
