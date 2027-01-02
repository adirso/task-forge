import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { trustedDiffSchema, agentArtifactTypeSchema } from "@taskforge/contracts";
import { db } from "../db/database.js";
import { createUnitOfWork } from "../infrastructure/database.js";
import { TaskGateApplicationService } from "../application/gate-service.js";

const service = new TaskGateApplicationService(createUnitOfWork(db));
const context = (request: { authUser: { id: string; kind: import("@taskforge/contracts").UserKind; role: "ADMIN" | "MEMBER"; name: string; tokenScopes: string[] | null } }) => ({ actor: { userId: request.authUser.id, kind: request.authUser.kind, role: request.authUser.role, name: request.authUser.name, tokenScopes: request.authUser.tokenScopes as import("../application/context.js").TokenScope[] | null } });
const sha = z.string().regex(/^[0-9a-f]{7,64}$/i);
const feedback = z.object({
  sourceId: z.string().regex(/^[A-Za-z0-9_=-]{1,255}$/),
  body: z.string().trim().min(1).max(65536),
  filePath: z.string().min(1).max(1024).nullable(),
  lineNumber: z.number().int().positive().nullable(),
});
const evidence = z.object({
  queue: z.object({ position: z.number().int().positive(), reason: z.enum(["dependencies", "earlier merges", "checks", "target update", "GitHub queue", "repair", "merge"]), updateTarget: sha.optional(), submitted: z.boolean().optional(), checksSince: z.number().int().nonnegative().optional() }).optional(),
  verifiedUpdate: z.object({ previous: sha, target: sha }).optional(), diff: trustedDiffSchema.optional(), feedback: z.array(feedback).max(500).optional(), pullRequestUrl: z.string().url().optional(), baseRef: z.string().trim().min(1).max(255).optional(), mergeConflict: z.boolean().optional(), headSha: sha, requiredChecks: z.array(z.string().trim().min(1).max(160)).max(100), requiredArtifactTypes: z.array(agentArtifactTypeSchema).max(9).optional(), checks: z.array(z.object({ name: z.string().trim().min(1).max(160), status: z.enum(["PASS", "FAIL", "PENDING"]), headSha: sha, detailsUrl: z.string().url().nullable().optional() })).max(200) });
const execution = z.object({ headSha: sha, pullRequestUrl: z.string().url(), baseRef: z.string().min(1).max(255) });
const lease = execution.extend({ holder: z.string().uuid(), release: z.boolean() });
const result = execution.extend({ status: z.enum(["FAILED", "MERGED"]), error: z.enum(["GITHUB_ERROR", "HEAD_CHANGED", "POLICY_BLOCKED", "CHECKS_NOT_PASSING"]).optional() });
const approval = z.object({ headSha: sha, deferUntilHuman: z.boolean().optional() });
const head = z.object({ headSha: sha });

export async function gateRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);
  app.get<{ Params: { taskId: string } }>("/tasks/:taskId/gate", async (request) => service.snapshot(context(request), request.params.taskId));
  app.put<{ Params: { taskId: string } }>("/tasks/:taskId/gate", async (request) => ({ gate: await service.record(context(request), request.params.taskId, evidence.parse(request.body)) }));
  app.post<{ Params: { taskId: string } }>("/tasks/:taskId/gate/approve", async (request) => {
    const { headSha, deferUntilHuman } = approval.parse(request.body);
    return { gate: await service.approve(context(request), request.params.taskId, headSha, deferUntilHuman) };
  });
  app.post<{ Params: { taskId: string } }>("/tasks/:taskId/gate/lease", async request => service.lease(context(request), request.params.taskId, lease.parse(request.body)));
  app.post<{ Params: { taskId: string } }>("/tasks/:taskId/gate/execute", async (request) => ({ gate: await service.execute(context(request), request.params.taskId, execution.parse(request.body)) }));
  app.post<{ Params: { taskId: string } }>("/tasks/:taskId/gate/result", async (request) => ({ gate: await service.result(context(request), request.params.taskId, result.parse(request.body)) }));
  app.post<{ Params: { taskId: string } }>("/tasks/:taskId/gate/merge", async (request) => ({ gate: await service.merge(context(request), request.params.taskId, head.parse(request.body).headSha) }));
}
