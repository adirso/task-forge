import type { FastifyInstance } from "fastify";
import { runLimitDecisionSchema, taskManagementActionSchema } from "@taskforge/contracts";
import { db } from "../db/database.js";
import { createUnitOfWork } from "../infrastructure/database.js";
import { ManagementApplicationService } from "../application/management-service.js";

const service = new ManagementApplicationService(createUnitOfWork(db));
const context = (request: { authUser: { id: string; kind: import("@taskforge/contracts").UserKind; role: "ADMIN" | "MEMBER"; name: string; tokenScopes: string[] | null } }) => ({ actor: { userId: request.authUser.id, kind: request.authUser.kind, role: request.authUser.role, name: request.authUser.name, tokenScopes: request.authUser.tokenScopes as import("../application/context.js").TokenScope[] | null } });

export async function managementRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);
  app.get<{ Params: { projectId: string } }>("/projects/:projectId/management", { schema: { tags: ["Management"], summary: "Read what One Above All needs to manage the active phase" } }, async (request) => ({ management: await service.snapshot({ ...context(request), projectId: request.params.projectId }) }));
  app.get<{ Params: { projectId: string } }>("/projects/:projectId/management/status", { schema: { tags: ["Management"], summary: "See whether One Above All is running and which tasks need a person" } }, async (request) => ({ status: await service.status({ ...context(request), projectId: request.params.projectId }) }));
  app.post<{ Params: { id: string } }>("/tasks/:id/management", { schema: { tags: ["Management"], summary: "Hand over, retry, or hold a task as the project's manager" } }, async (request) => ({ result: await service.act(context(request), request.params.id, taskManagementActionSchema.parse(request.body)) }));
  app.post<{ Params: { id: string } }>("/tasks/:id/management/run-limit", { schema: { tags: ["Management"], summary: "Allow a held task more agent runs, or stop it" } }, async (request) => service.decideRunLimit(context(request), request.params.id, runLimitDecisionSchema.parse(request.body)));
  app.delete<{ Params: { id: string } }>("/tasks/:id/management/hold", { schema: { tags: ["Management"], summary: "Let One Above All continue with a stuck task" } }, async (request) => service.release(context(request), request.params.id));
}
