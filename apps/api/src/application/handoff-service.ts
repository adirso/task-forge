import { clearStaleProof } from "./criteria.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import { assertTokenScope, type RequestContext } from "./context.js";
import type { AgentHandoffEntity, TaskEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";

const sha = /^[0-9a-f]{7,64}$/i;
function redact(value: string) { return value.replace(/(authorization\s*:\s*bearer\s+|\b(?:token|password|secret|api[_-]?key)\s*[=:]\s*)([^\s,;]+)/gi, "$1[REDACTED]").replace(/\btfr?_[A-Za-z0-9_-]+\b/g, "tf_[REDACTED]").replace(/\b(?:sk|whsec)_[A-Za-z0-9_-]+\b/g, "[REDACTED]"); }
export class AgentHandoffApplicationService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly now = () => new Date().toISOString()) {}
  async get(context: RequestContext, runId: string) { return this.unitOfWork.run(async r => { const run = await r.runs.findById(runId); if (!run) throw new NotFoundError("Agent run"); await this.authorize(r, context, run.projectId); return r.handoffs.findByRun(runId); }); }
  async save(context: RequestContext, runId: string, input: Omit<AgentHandoffEntity, "runId" | "taskId" | "createdAt" | "updatedAt"> & { controlVersion?: number }) {
    return this.unitOfWork.run(async r => { const run = await r.runs.findById(runId); if (!run) throw new NotFoundError("Agent run"); await this.authorize(r, context, run.projectId); if (run.kind === "PLAN") throw new ValidationError("Planning runs cannot publish handoffs"); if (context.actor.kind === "AGENT" && (run.status !== "RUNNING" || run.leaseOwner !== context.actor.userId)) { if (input.controlVersion !== undefined && input.controlVersion !== run.controlVersion) throw new ConflictError("Agent run control decision superseded this worker"); throw new ValidationError("Agent run lease is not owned by this actor"); } if (input.headSha && !sha.test(input.headSha)) throw new ValidationError("headSha must be a hexadecimal commit SHA"); if (input.status === "PUBLISHED" && (!input.branch || !input.headSha || !input.branchPublished || !input.pullRequestUrl || !input.pullRequestState)) throw new ValidationError("Published handoff requires branch, head SHA, published branch, and pull request metadata"); const task = input.status === "PUBLISHED" ? await this.publishableTask(r, context, run.taskId, input) : null; const existing = await r.handoffs.findByRun(runId); const now = this.now(); const { controlVersion: _controlVersion, ...evidence } = input; const entity: AgentHandoffEntity = { runId, taskId: run.taskId, ...evidence, lastError: evidence.lastError ? redact(evidence.lastError).slice(0, 1000) : null, createdAt: existing?.createdAt ?? now, updatedAt: now }; const saved = await r.handoffs.save(entity); if (task) await this.recordOnTask(r, context, task, saved); return saved; });
  }
  /** Publishing writes the task's branch and pull request, so check everything that needs before saving either record. */
  private async publishableTask(r: RepositorySet, context: RequestContext, taskId: string, input: Pick<AgentHandoffEntity, "pullRequestUrl" | "pullRequestTitle">) {
    assertTokenScope(context, "task:update:branch");
    const task = await r.tasks.findById(taskId);
    if (!task) throw new NotFoundError("Task");
    if (!input.pullRequestTitle?.trim() && !(task.pullRequestUrl === input.pullRequestUrl && task.pullRequestTitle?.trim())) throw new ValidationError("Published handoff requires pullRequestTitle because the task has no title for this pull request yet");
    return task;
  }
  /** Show the published pull request on the task. Unchanged details leave no trace, so retries stay idempotent. */
  private async recordOnTask(r: RepositorySet, context: RequestContext, task: TaskEntity, handoff: AgentHandoffEntity) {
    await clearStaleProof(r, task, handoff.headSha);
    const samePullRequest = task.pullRequestUrl === handoff.pullRequestUrl;
    const details = {
      branch: handoff.branch,
      pullRequestUrl: handoff.pullRequestUrl,
      // Only the same pull request may leave its title out.
      pullRequestTitle: handoff.pullRequestTitle?.trim() || task.pullRequestTitle,
      // A merge is final, so a late retry must not reopen it.
      pullRequestState: samePullRequest && task.pullRequestState === "MERGED" ? task.pullRequestState : handoff.pullRequestState,
    };
    const changes = Object.fromEntries(Object.entries(details).filter(([key, value]) => task[key as keyof typeof details] !== value));
    if (!Object.keys(changes).length) return;
    await r.tasks.update(task.id, changes);
    await r.activity.record({ projectId: task.projectId, taskId: task.id, actorId: context.actor.userId, action: "task.pull_request_recorded", metadata: { runId: handoff.runId, ...changes } });
  }
  async validate(context: RequestContext, runId: string) { const value = await this.get(context, runId); if (!value || value.status !== "PUBLISHED" || !value.branch || !value.headSha || !value.branchPublished || !value.pullRequestUrl || !value.pullRequestState) throw new ValidationError("Review handoff requires published branch, head SHA, and pull request evidence"); return value; }
  private async authorize(r: RepositorySet, context: RequestContext, projectId: string) { const project = await r.projects.findById(projectId); if (!project) throw new NotFoundError("Project"); if (context.actor.role !== "ADMIN" && !(await r.memberships.isMember(projectId, context.actor.userId))) throw new ForbiddenError("You are not a member of this project"); return project; }
}
