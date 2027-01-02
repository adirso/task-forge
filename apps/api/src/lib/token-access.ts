import type { FastifyRequest } from "fastify";
import type { TokenScope } from "@taskforge/contracts";
import { RUN_CREDENTIAL_SCOPES } from "../application/run-credential-service.js";

/** One permission, every one of `all`, at least one of `any`, or never available to a limited token. */
type Requirement = TokenScope | { all: TokenScope[] } | { any: TokenScope[] } | "UNRESTRICTED_ONLY";

/**
 * What a token with a permission list needs for each write endpoint. This is an allow-list on
 * purpose: a new write endpoint is refused for these tokens until someone adds it here.
 * UNRESTRICTED_ONLY covers accounts, credentials, and human approvals, where a limited token could
 * otherwise give itself more access or sign off its own work.
 */
export const WRITE_PERMISSIONS: Record<string, Requirement> = {
  "POST /api/projects": "project:manage",
  "PATCH /api/projects/order": "project:manage",
  "PATCH /api/projects/:id/lessons/:cause": "project:manage",
  "PATCH /api/projects/:id": "project:manage",
  "DELETE /api/projects/:id": "project:manage",
  "POST /api/projects/:id/agent-workflow/enable": "project:manage",
  "POST /api/projects/:id/archive": "project:manage",
  "POST /api/projects/:id/restore": "project:manage",
  "POST /api/projects/:id/members": "project:manage",
  "DELETE /api/projects/:id/members/:userId": "project:manage",
  "PUT /api/projects/:projectId/agent-budgets/:scope/:scopeId": "project:manage",
  "DELETE /api/projects/:projectId/agent-budgets/:scope/:scopeId": "project:manage",

  "POST /api/projects/:projectId/phases": "phase:manage",
  "PATCH /api/phases/:id": "phase:manage",
  "DELETE /api/phases/:id": "phase:manage",
  "POST /api/projects/:projectId/phases/:id/branch": "phase:manage",
  "POST /api/projects/:projectId/phases/:id/merge-to-main": "phase:manage",

  "POST /api/projects/:projectId/automations": "automation:manage",
  "POST /api/projects/:projectId/automations/copy": "automation:manage",
  "PATCH /api/automations/:id": "automation:manage",
  "DELETE /api/automations/:id": "automation:manage",

  "POST /api/projects/:projectId/issue-imports": "task:create",
  "POST /api/projects/:projectId/tasks": "task:create",
  "POST /api/projects/:projectId/tasks/claim": "task:claim",
  // The task service then checks the permission for each field in the request.
  "PATCH /api/tasks/:id": { any: ["task:update:status", "task:update:branch", "task:update:meta", "task:gate:approve"] },
  "POST /api/tasks/:id/dependencies": "task:update:meta",
  "POST /api/tasks/:id/route": "task:update:meta",
  "DELETE /api/tasks/:id": "task:delete",
  "POST /api/tasks/:id/management": "task:orchestrate",
  "POST /api/tasks/:id/management/run-limit": "UNRESTRICTED_ONLY",
  "DELETE /api/tasks/:id/management/hold": "UNRESTRICTED_ONLY",
  "POST /api/tasks/:id/updates": "task:update:notes",
  "POST /api/tasks/:id/agent-logs": "task:update:notes",
  "POST /api/tasks/:id/attachments": "task:attachment",
  "DELETE /api/attachments/:id": "task:attachment",
  "POST /api/tasks/:taskId/findings": "task:finding",
  "POST /api/findings/:findingId/disposition": "task:finding",
  "POST /api/tasks/:taskId/plans": "task:plan",
  "POST /api/tasks/:taskId/plans/:planId/decision": "UNRESTRICTED_ONLY",
  "PUT /api/tasks/:taskId/gate": "task:gate:evidence",
  "POST /api/tasks/:taskId/gate/approve": "task:gate:approve",
  "POST /api/tasks/:taskId/gate/lease": "task:gate:execute",
  "POST /api/tasks/:taskId/gate/execute": "task:gate:execute",
  "POST /api/tasks/:taskId/gate/result": "task:gate:execute",
  "POST /api/tasks/:taskId/gate/merge": "UNRESTRICTED_ONLY",

  "POST /api/tasks/:taskId/runs": "task:run",
  "POST /api/tasks/:taskId/runs/force-cycle": "task:run",
  "POST /api/runs/:id/claim": "task:run",
  "POST /api/runs/:id/heartbeat": "task:run",
  "PUT /api/runs/:id/model": "task:run",
  "POST /api/runs/:id/complete": "task:run",
  "POST /api/runs/:id/defer": "task:run",
  "POST /api/runs/:id/interventions": "task:run",
  "POST /api/runs/:id/context-pack/refresh": "task:run",
  "PUT /api/runs/:id/handoff": "task:run",
  "POST /api/runs/:id/handoff/validate": "task:run",
  "POST /api/runs/:id/usage": "task:run",
  "POST /api/runs/:id/artifacts": "task:artifact",
  // The credential can do all of this, so the token that asks for it must be able to as well.
  "POST /api/runs/:id/credential": { all: ["task:run", "task:finding", ...RUN_CREDENTIAL_SCOPES] },
  "DELETE /api/runs/:id/credential": "task:run",

  "PATCH /api/notifications/:id/read": "notification:manage",
  "POST /api/notifications/read-all": "notification:manage",

  "PATCH /api/alerts": "UNRESTRICTED_ONLY",
  "POST /api/alerts/link": "UNRESTRICTED_ONLY",
  "DELETE /api/alerts/link": "UNRESTRICTED_ONLY",
  "POST /api/alerts/test": "UNRESTRICTED_ONLY",
  "PUT /api/alerts/channel": "UNRESTRICTED_ONLY",
  "DELETE /api/alerts/channel": "UNRESTRICTED_ONLY",
  "POST /api/auth/password": "UNRESTRICTED_ONLY",
  "PATCH /api/users/me": "UNRESTRICTED_ONLY",
  "POST /api/users/:id/avatar": "UNRESTRICTED_ONLY",
  "DELETE /api/users/:id/avatar": "UNRESTRICTED_ONLY",
  "POST /api/users/agents": "UNRESTRICTED_ONLY",
  "POST /api/users/integrations": "UNRESTRICTED_ONLY",
  "PATCH /api/users/:id/capabilities": "UNRESTRICTED_ONLY",
  "DELETE /api/users/:id": "UNRESTRICTED_ONLY",
  "POST /api/users/:id/tokens": "UNRESTRICTED_ONLY",
  "POST /api/users/:id/tokens/:tokenId/reveal": "UNRESTRICTED_ONLY",
  "DELETE /api/users/tokens/:id": "UNRESTRICTED_ONLY",
  "PATCH /api/users/:id/webhook": "UNRESTRICTED_ONLY",
  "POST /api/users/:id/webhook-secret/rotate": "UNRESTRICTED_ONLY",
  "DELETE /api/users/webhook-deliveries/retention": "UNRESTRICTED_ONLY",
  "POST /api/users/webhook-deliveries/:deliveryId/retry": "UNRESTRICTED_ONLY",
  "POST /api/people/invites": "UNRESTRICTED_ONLY",
  "POST /api/people/:id/reset-link": "UNRESTRICTED_ONLY",
  "DELETE /api/people/links/:id": "UNRESTRICTED_ONLY",
  "POST /api/people/:id/deactivate": "UNRESTRICTED_ONLY",
  "POST /api/people/:id/reactivate": "UNRESTRICTED_ONLY",
  "POST /api/backup/restore": "UNRESTRICTED_ONLY",
};

/** null means unrestricted. A saved list that cannot be read grants nothing. */
export function parseTokenScopes(saved: string | null): TokenScope[] | null {
  if (!saved) return null;
  try {
    const scopes: unknown = JSON.parse(saved);
    return Array.isArray(scopes) ? scopes : [];
  } catch {
    return [];
  }
}

/** Why a token with this permission list may not make the request, or null when it may. */
export function tokenWriteRefusal(request: FastifyRequest, scopes: string[]): string | null {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return null;
  const requirement = WRITE_PERMISSIONS[`${request.method} ${(request.routeOptions.url ?? "").replace(/\/$/, "")}`];
  if (!requirement || requirement === "UNRESTRICTED_ONLY") return "This token has a permission list, and no permission allows this action. Sign in, or use a token without a permission list.";
  const quote = (names: string[]) => names.map((name) => `'${name}'`).join(", ");
  if (typeof requirement === "object" && "any" in requirement) return requirement.any.some((scope) => scopes.includes(scope)) ? null : `This token needs at least one of these permissions: ${quote(requirement.any)}.`;
  const missing = (typeof requirement === "string" ? [requirement] : requirement.all).filter((scope) => !scopes.includes(scope));
  if (!missing.length) return null;
  return missing.length === 1 ? `This token does not have the '${missing[0]}' permission. Required to perform this action.` : `This token does not have these permissions: ${quote(missing)}. Required to perform this action.`;
}
