import { McpServer } from "@modelcontextprotocol/server";
import { pullRequestStateSchema, TASK_STATUSES, TASK_TYPES, taskPrioritySchema } from "@taskforge/contracts";
import type { Project, Task } from "@taskforge/contracts";
import * as z from "zod";
import type { TaskForgeClient } from "./client.js";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const isUuid = (value: string) => new RegExp(`^${UUID}$`, "i").test(value);

const uuid = z.string().regex(new RegExp(`^${UUID}$`, "i"), "Use a UUID");
const projectRef = z.string().regex(new RegExp(`^(?:[a-z][a-z0-9]{1,7}|${UUID})$`, "i"), "Use a project key such as TF, or a project id").describe("Project key such as TF, or project id");
const taskRef = z.string().regex(new RegExp(`^(?:[a-z][a-z0-9]*-\\d+|${UUID})$`, "i"), "Use a task key such as TF-12, or a task id").describe("Task key such as TF-12, or task id");
const assignee = z.string().regex(new RegExp(`^(?:me|${UUID})$`, "i"), 'Use "me" or a user id').describe('"me" for this agent, or a user id');
const status = z.enum(TASK_STATUSES).describe("Must be one of the project's availableStatuses, see get_context");
const priority = z.enum(taskPrioritySchema.options);
const type = z.enum(TASK_TYPES);
const runId = uuid.describe("Run id from a signed assignment, if you were given one");
const dependsOn = z.array(taskRef).max(50).describe("Every task that must finish first. Replaces the whole list; [] clears it");

// Fields sent to the API under the same name. The others are translated in taskBody().
const plainFields = {
  title: z.string().trim().min(1).max(240),
  description: z.string().max(10000).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(50).optional().describe("Ordered requirements. Replaces all criteria."),
  definitionOfDone: z.string().max(10000).optional().describe("The observable outcome that completes the task"),
  status: status.optional(),
  priority: priority.optional(),
  type: type.optional(),
  branch: z.string().max(255).nullable().optional(),
  dueDate: z.iso.date().nullable().optional(),
  estimatePoints: z.number().int().min(0).max(100).nullable().optional(),
  phaseId: uuid.nullable().optional(),
  pullRequestUrl: z.url().nullable().optional(),
  pullRequestTitle: z.string().max(240).nullable().optional(),
  pullRequestState: z.enum(pullRequestStateSchema.options).nullable().optional(),
  tags: z.array(z.string()).max(20).optional().describe("Replaces the whole list"),
};
const translatedFields = { assignee: assignee.nullable().optional(), parent: taskRef.nullable().optional(), dependsOn: dependsOn.optional() };
const createFields = { ...plainFields, ...translatedFields };
const criterionRef = { number: z.number().int().min(1).max(50), headSha: z.string().regex(/^[0-9a-f]{7,64}$/i) };
const updateFields = {
  criterionProof: z.strictObject({ ...criterionRef, type: z.enum(["TEST", "ARTIFACT", "NOTE", "NOT_VERIFIED"]), value: z.string().trim().min(1).max(1000).describe("Test, artifact ID, note or reason verification was skipped") }).optional(),
  criterionReview: z.strictObject({ ...criterionRef, decision: z.enum(["ACCEPTED", "REJECTED"]), comment: z.string().trim().min(1).max(1000).optional() }).optional(),
  ...createFields, title: plainFields.title.optional(), runId: runId.optional() };

/** API names this server sends. A test checks them against the contract, because the API drops unknown names silently. */
export const FORWARDED_CREATE_FIELDS = [...Object.keys(plainFields), "assigneeId", "parentId", "dependencyIds"];
export const FORWARDED_UPDATE_FIELDS = [...FORWARDED_CREATE_FIELDS, "runId", "criterionProof", "criterionReview"];

/** An object that rejects unknown fields and says which ones it accepts. */
const fields = <Shape extends z.ZodRawShape>(shape: Shape) => z.strictObject(shape, {
  error: (issue) => issue.code === "unrecognized_keys"
    ? `Unknown field ${issue.keys.map((key) => `"${key}"`).join(", ")}. Allowed fields: ${Object.keys(shape).join(", ") || "none"}`
    : undefined,
});

type Context = { project: Project; task: Task | null };
type TranslatedInput = { assignee?: string | null; parent?: string | null; dependsOn?: string[] };

const projectView = (project: Project) => ({
  id: project.id, key: project.key, name: project.name, description: project.description, repoUrl: project.repoUrl,
  availableStatuses: project.availableStatuses, defaultStatus: project.defaultStatus, mergeTarget: project.mergeTarget, agentWorkflow: project.agentWorkflow,
});
const taskSummary = (project: Project, task: Task) => ({
  key: `${project.key}-${task.number}`, id: task.id, title: task.title, status: task.status, priority: task.priority, type: task.type,
  assigneeId: task.assigneeId, phaseId: task.phaseId, branch: task.branch, tags: task.tags,
  dependsOn: (task.dependencies ?? []).map((dependency) => `${dependency.projectKey}-${dependency.number}`), blockedReason: task.blockedReason,
});
const taskView = (project: Project, task: Task) => ({
  ...taskSummary(project, task),
  description: task.description, definitionOfDone: task.definitionOfDone, criteria: task.criteria, parentId: task.parentId, dueDate: task.dueDate, estimatePoints: task.estimatePoints,
  pullRequestUrl: task.pullRequestUrl, pullRequestTitle: task.pullRequestTitle, pullRequestState: task.pullRequestState,
  updates: task.updates?.map((update) => ({ author: update.author?.name, createdAt: update.createdAt, body: update.body })),
});

export function createServer(api: TaskForgeClient) {
  const server = new McpServer({ name: "taskforge", version: "0.1.0" });

  const context = (query: { project?: string; task?: string }) => api.request<Context>("GET", `/context?${new URLSearchParams(query)}`);
  const project = async (ref: string) => (await context({ project: ref })).project;
  const task = async (ref: string) => {
    const found = await context({ task: ref });
    if (!found.task) throw new Error(`Task ${ref} was not found`);
    return { project: found.project, task: found.task };
  };
  const taskId = async (ref: string) => isUuid(ref) ? ref : (await task(ref)).task.id;
  const userId = async (ref: string) => ref.toLowerCase() === "me" ? (await api.request<{ user: { id: string } }>("GET", "/auth/me")).user.id : ref;

  /** Turns task keys and "me" into the ids and field names the API expects. */
  const taskBody = async ({ assignee, parent, dependsOn, ...plain }: TranslatedInput & Record<string, unknown>) => ({
    ...plain,
    ...(assignee === undefined ? {} : { assigneeId: assignee && await userId(assignee) }),
    ...(parent === undefined ? {} : { parentId: parent && await taskId(parent) }),
    ...(dependsOn === undefined ? {} : { dependencyIds: await Promise.all(dependsOn.map(taskId)) }),
  });

  const respond = async (work: () => Promise<object>) => {
    try {
      return { content: [{ type: "text" as const, text: api.redact(JSON.stringify(await work(), null, 2)) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: api.redact(error instanceof Error ? error.message : "The request failed") }], isError: true };
    }
  };
  const readOnly = { readOnlyHint: true };

  server.registerTool("list_projects", { description: "List the projects this agent is a member of.", inputSchema: fields({}), annotations: readOnly },
    () => respond(async () => ({ projects: (await api.request<{ projects: Project[] }>("GET", "/projects")).projects.map(projectView) })));

  server.registerTool("get_context", {
    description: "Read a project's settings, or one task with its definition of done, dependencies, and recent updates. Read this before changing a status.",
    inputSchema: fields({ project: projectRef.optional(), task: taskRef.optional() }).refine((input) => input.project || input.task, "Provide a project or a task"),
    annotations: readOnly,
  }, (input) => respond(async () => {
    const found = await context(input);
    return { project: projectView(found.project), task: found.task && taskView(found.project, found.task) };
  }));

  const phaseGoal = z.string().trim().min(1).max(1000);
  const phaseNumber = z.number().int().min(1).max(10000).optional();

  server.registerTool("list_phases", {
    description: "List project phases with IDs, numbers, goals, active flags and task counts.",
    inputSchema: fields({ project: projectRef }),
    annotations: readOnly,
  }, ({ project: ref }) => respond(async () => api.request<object>("GET", `/projects/${(await project(ref)).id}/phases`)));

  server.registerTool("create_phase", {
    description: "Create an inactive phase. Omit number for the next free number. Use phase.id as phaseId in create_task.",
    inputSchema: fields({ project: projectRef, goal: phaseGoal, number: phaseNumber }),
  }, ({ project: ref, goal, number }) => respond(async () =>
    api.request<object>("POST", `/projects/${(await project(ref)).id}/phases`, { goal, number, isActive: false })));

  server.registerTool("update_phase", {
    description: "Change a phase's goal or number without changing its active state.",
    inputSchema: fields({ phaseId: uuid, goal: phaseGoal.optional(), number: phaseNumber })
      .refine(({ goal, number }) => goal !== undefined || number !== undefined, "Provide a goal or number"),
  }, ({ phaseId, goal, number }) => respond(async () => api.request<object>("PATCH", `/phases/${phaseId}`, { goal, number })));

  server.registerTool("list_tasks", {
    description: "List a project's tasks, with optional filters. Pass page.nextCursor back as cursor to read more.",
    inputSchema: fields({ project: projectRef, status: status.optional(), assignee: assignee.optional(), priority: priority.optional(), type: type.optional(), phaseId: uuid.optional(), tag: z.string().optional(), search: z.string().optional(), cursor: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }),
    annotations: readOnly,
  }, ({ project: ref, assignee, search, ...filters }) => respond(async () => {
    const found = await project(ref);
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries({ ...filters, q: search, assigneeId: assignee && await userId(assignee) })) if (value !== undefined) query.set(name, String(value));
    const result = await api.request<{ tasks: Task[]; page: object }>("GET", `/projects/${found.id}/tasks?${query}`);
    return { tasks: result.tasks.map((item) => taskSummary(found, item)), page: result.page };
  }));

  server.registerTool("claim_next_task", {
    description: "Assign the next ready, unassigned task in a project to this agent and move it to IN_PROGRESS. To take a specific task, use update_task with assignee \"me\".",
    inputSchema: fields({ project: projectRef, phaseId: uuid.optional(), priority: priority.optional(), runId: runId.optional() }),
  }, ({ project: ref, ...options }) => respond(async () => {
    const found = await project(ref);
    return { task: taskView(found, (await api.request<{ task: Task }>("POST", `/projects/${found.id}/tasks/claim`, options)).task) };
  }));

  server.registerTool("create_task", {
    description: "Create a task. Without phaseId it joins the project's active phase.",
    inputSchema: fields({ project: projectRef, ...createFields }),
  }, ({ project: ref, ...input }) => respond(async () => {
    const found = await project(ref);
    return { task: taskView(found, (await api.request<{ task: Task }>("POST", `/projects/${found.id}/tasks`, await taskBody(input))).task) };
  }));

  server.registerTool("update_task", {
    description: "Change a task. Send only the fields to change; null clears a field that allows it.",
    inputSchema: fields({ task: taskRef, ...updateFields }).refine(({ task: _task, runId: _runId, ...changes }) => Object.values(changes).some((value) => value !== undefined), "Provide at least one field to change"),
  }, ({ task: ref, ...input }) => respond(async () => {
    const found = await task(ref);
    return { task: taskView(found.project, (await api.request<{ task: Task }>("PATCH", `/tasks/${found.task.id}`, await taskBody(input))).task) };
  }));

  server.registerTool("set_dependencies", {
    description: "Replace the list of tasks that must finish before this one.",
    inputSchema: fields({ task: taskRef, dependsOn }),
  }, ({ task: ref, ...input }) => respond(async () => {
    const found = await task(ref);
    return { task: taskView(found.project, (await api.request<{ task: Task }>("POST", `/tasks/${found.task.id}/dependencies`, await taskBody(input))).task) };
  }));

  server.registerTool("post_update", {
    description: "Post a progress note to a task's timeline, where people read it. Never include secrets.",
    inputSchema: fields({ task: taskRef, body: z.string().trim().min(1).max(10000) }),
  }, ({ task: ref, body }) => respond(async () => {
    const { update } = await api.request<{ update: { id: string; createdAt: string } }>("POST", `/tasks/${await taskId(ref)}/updates`, { body });
    return { update: { id: update.id, createdAt: update.createdAt } };
  }));

  return server;
}
