import type { RequestContext } from "./context.js";
import type { TaskEntity } from "./models.js";
import type { RepositorySet } from "./repositories.js";

/** Cancelling a task takes back its pending merge, so reopening it later needs a new human authorization. */
export async function revokeMergeOnCancellation(r: RepositorySet, context: RequestContext, before: TaskEntity, after: TaskEntity, now: string) {
  if (after.status !== "CANCELLED" || before.status === "CANCELLED") return;
  const headSha = await r.gates?.revokeMergeAuthorization(after.id, now);
  if (headSha) await r.activity.record({ projectId: after.projectId, taskId: after.id, actorId: context.actor.userId, action: "task.merge_revoked", metadata: { headSha, reason: "TASK_CANCELLED" } });
}
