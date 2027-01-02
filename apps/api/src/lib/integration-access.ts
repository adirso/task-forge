import type { FastifyRequest } from "fastify";

/**
 * Integrations are external services with read-only access to the projects they were added to.
 * Both lists below are allow-lists on purpose: a new route or response field stays hidden from
 * integrations until someone adds it here.
 */
const READABLE_ROUTES = new Set([
  "/api/auth/me",
  "/api/context",
  "/api/projects",
  "/api/projects/:id",
  "/api/projects/:projectId/phases",
  "/api/projects/:projectId/tags",
  "/api/projects/:projectId/tasks",
  "/api/tasks/:id",
  "/api/tasks/:id/updates",
]);

export const INTEGRATION_FORBIDDEN_MESSAGE = "Integrations are read-only and can only view project, phase, and task information, including task updates";

export function integrationMayAccess(request: FastifyRequest) {
  return request.method === "GET" && READABLE_ROUTES.has((request.routeOptions.url ?? "").replace(/\/$/, ""));
}

type View = (value: unknown) => unknown;
type Shape = Record<string, true | View>;

const view = (shape: Shape): View => (value) => {
  if (Array.isArray(value)) return value.map(view(shape));
  if (typeof value !== "object" || value === null) return value;
  const source = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(shape).filter(([key]) => source[key] !== undefined).map(([key, field]) => [key, field === true ? source[key] : field(source[key])]));
};

const user = view({ id: true, name: true, kind: true, avatarUrl: true, projectRole: true });
const phase = view({ id: true, projectId: true, number: true, goal: true, isActive: true, createdAt: true, updatedAt: true, taskCount: true, nonDoneTaskCount: true, completedTaskCount: true, cancelledTaskCount: true });
const tag = view({ id: true, projectId: true, name: true, createdAt: true, taskCount: true });
const project = view({ id: true, key: true, name: true, description: true, repoUrl: true, color: true, availableStatuses: true, defaultStatus: true, ownerId: true, archivedAt: true, createdAt: true, updatedAt: true, taskCount: true, members: user });
const task = view({
  id: true, projectId: true, number: true, title: true, description: true, definitionOfDone: true, criteria: true, status: true, priority: true, type: true,
  assigneeId: true, creatorId: true, parentId: true, branch: true, dueDate: true, estimatePoints: true, phaseId: true,
  pullRequestUrl: true, pullRequestTitle: true, pullRequestState: true, statusDurations: true, position: true, createdAt: true, updatedAt: true,
  assignee: user, creator: user, phase, tags: tag, dependencies: true, blockedReason: true, subtasks: (value) => task(value),
});
const update = view({ id: true, taskId: true, authorId: true, body: true, createdAt: true, updatedAt: true, author: user });

export const integrationResponse = view({ user, project, projects: project, phases: phase, tags: tag, task, tasks: task, updates: update, page: true });
