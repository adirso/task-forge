import type { FastifyInstance } from "fastify";
import { db } from "../db/database.js";
import { createUnitOfWork } from "../infrastructure/database.js";
import { ContextApplicationService } from "../application/cross-cutting-services.js";
import { taskResponse } from "../lib/task-response.js";

type ContextQuery = { project?: string; task?: string };
const service = new ContextApplicationService(createUnitOfWork(db));
const context = (request: { authUser: { id: string; kind: import("@taskforge/contracts").UserKind; role: "ADMIN" | "MEMBER"; name: string; tokenScopes: string[] | null } }) => ({ actor: { userId: request.authUser.id, kind: request.authUser.kind, role: request.authUser.role, name: request.authUser.name, tokenScopes: (request.authUser.tokenScopes ?? null) as import("../application/context.js").TokenScope[] | null } });

export async function contextRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);
  app.get<{ Querystring: ContextQuery }>("/", { schema: { tags: ["Context"], summary: "Resolve shareable project and task query parameters" } }, async (request) => { const result = await service.resolve(context(request), request.query); return { ...result, task: result.task ? taskResponse(result.task) : null }; });
}
