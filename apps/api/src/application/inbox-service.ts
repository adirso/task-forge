import type { InboxItem, InboxItemType } from "@taskforge/contracts";
import type { RequestContext } from "./context.js";
import type { UnitOfWork } from "./repositories.js";

const REASONS: Record<InboxItemType, string> = {
  AGENT_QUESTION: "An agent asked a question and is waiting for your answer",
  PLAN_APPROVAL: "An agent proposed a plan that needs your approval",
  MERGE_DECISION: "Approved work is waiting for your merge decision",
  PENDING_DECISION: "This task is waiting for a decision",
  RUN_LIMIT_REQUEST: "This task has used all its agent runs; allow more or stop here",
  TASK_STUCK: "One Above All stopped working on this task and needs your help",
  FAILED_RUN: "An agent run failed and needs your attention",
  PHASE_COMPLETE: "Every task in this phase is finished; choose when to start the next one",
};
/** Most urgent first: a question blocks an agent that is otherwise ready to continue. */
const ORDER = Object.keys(REASONS) as InboxItemType[];

export class InboxApplicationService {
  constructor(private readonly unitOfWork: UnitOfWork) {}

  async list(context: RequestContext): Promise<InboxItem[]> {
    return this.unitOfWork.run(async (repositories) => {
      const { userId, kind, role } = context.actor;
      const projects = await repositories.projects.listAccessible(userId, role === "ADMIN", "active");
      // Only owners and administrators may answer, approve, merge, or retry.
      const managed = new Set(kind === "HUMAN" ? projects.filter((project) => role === "ADMIN" || project.ownerId === userId).map((project) => project.id) : []);
      const waiting = await repositories.inbox.listWaiting(projects.map((project) => project.id));
      const tasks = waiting
        .filter((entry) => managed.has(entry.projectId) || (entry.type === "PENDING_DECISION" && entry.assigneeId === userId))
        .sort((left, right) => ORDER.indexOf(left.type) - ORDER.indexOf(right.type) || left.waitingSince.localeCompare(right.waitingSince))
        .map(({ sourceId, assigneeId: _assigneeId, ...entry }) => ({ ...entry, id: [entry.type, sourceId, entry.controlVersion].filter((part) => part !== null).join(":"), reason: REASONS[entry.type] }));
      const phases = (await repositories.inbox.listFinishedPhases([...managed]))
        .sort((left, right) => left.waitingSince.localeCompare(right.waitingSince))
        .map(({ workVersion, ...entry }) => ({ ...entry, id: [entry.type, entry.phase.id, workVersion].join(":"), reason: REASONS[entry.type] }));
      return [...tasks, ...phases];
    });
  }
}
