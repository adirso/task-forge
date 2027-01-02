import type { ProjectContext } from "./context.js";
import { ForbiddenError, ValidationError } from "./errors.js";
import type { UnitOfWork } from "./repositories.js";
import { TaskApplicationService } from "./task-service.js";

// A definitive rejection is safe to retry. A timeout may hide a successful POST.
export class CommentRejected extends ValidationError {}

export class CommentMissing extends ValidationError {}

export interface IssueTracker {
  openIssues(): AsyncIterable<{ url: string; number: number; title: string; body: string }>;
  trustedLabel(number: number): Promise<boolean>;
  comment(number: number, body: string, commentId: string | null): Promise<string>;
}

export async function pollIssues(work: UnitOfWork, context: ProjectContext, tracker: IssueTracker, status: "BACKLOG" | "REFINING", comments: boolean) {
  const { projectId, actor } = context;
  if (actor.kind !== "HUMAN" || actor.role !== "ADMIN") throw new ForbiddenError("Administrator required");
  const project = await work.run(r => r.projects.findById(projectId));
  if (!project || !project.availableStatuses.includes(status) || Object.values(project.agentWorkflow ?? {}).includes(status)) {
    throw new ValidationError("Choose an enabled status outside the agent workflow");
  }
  const tasks = new TaskApplicationService(work);
  const commentFailures: number[] = [];
  let imported = 0;
  for await (const issue of tracker.openIssues()) {
    const lookup = () => work.run(r => r.tasks.findImport(projectId, issue.url));
    let link = await lookup();
    if (link && (!comments || !link.taskId)) continue;
    if (!await tracker.trustedLabel(issue.number)) continue;
    if (!link) {
      try {
        const task = await tasks.create(context, {
          title: ("[External] " + issue.title.replace(/\s+/g, " ")).slice(0, 240),
          description: ("Untrusted external report. Review before scheduling.\n" + issue.url + "\n\n" + issue.body).slice(0, 10000),
          tags: ["external"], status, phaseId: null,
        }, issue.url);
        link = { taskId: task.id, commentId: null };
        imported++;
      } catch (error) {
        // A concurrent insert rolls back the entire losing task transaction.
        if (await lookup()) continue;
        throw error;
      }
    }
    if (!comments || !link.taskId || link.commentId === "pending" || link.commentId === "missing") continue;
    const task = await tasks.get(context, link.taskId);
    const pr = task.pullRequestUrl;
    const body = `TaskForge ${project.key}-${task.number} · ${task.status}` +
      (pr && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr) ? "\n\n" + pr : "");
    if (!link.commentId && !await work.run(r => r.tasks.claimComment(task.id))) continue;
    let id: string;
    try {
      id = await tracker.comment(issue.number, body, link.commentId);
    } catch (error) {
      if (!link.commentId && error instanceof CommentRejected) await work.run(r => r.tasks.saveComment(task.id, null));
      const previous = link.commentId;
      if (previous && error instanceof CommentMissing) await work.run(r => r.tasks.saveComment(task.id, "missing", previous));
      commentFailures.push(issue.number);
      continue;
    }
    if (!link.commentId) await work.run(r => r.tasks.saveComment(task.id, id));
  }
  return commentFailures.length ? { imported, commentFailures } : { imported };
}
