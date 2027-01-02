import { sharedPaths } from "@taskforge/contracts";
import type { ManagementSnapshot, ManagementTask, TaskManagementAction } from "@taskforge/contracts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** Runners ignore a new hand-over while they are still closing the previous job. */
export const SETTLE_MS = 5 * SECOND;
export const FIRST_RETRY_MS = MINUTE;
export const LATER_RETRY_MS = 5 * MINUTE;
export const START_TIMEOUT_MS = 10 * MINUTE;
export const HAND_OFF_TIMEOUT_MS = 5 * MINUTE;
export const UNAVAILABLE_TIMEOUT_MS = 15 * MINUTE;

export interface Decision { task: ManagementTask; action: TaskManagementAction }

/**
 * What to do next in one project. TaskForge resolves who gets each step and checks every action again,
 * so this only decides when to act. `unavailableSince` holds when each agent was first seen unavailable.
 */
export function decide(snapshot: ManagementSnapshot, unavailableSince: ReadonlyMap<string, number> = new Map()): Decision[] {
  if (!snapshot.activePhase) return [];
  const { workflow, policy } = snapshot;
  const now = Date.parse(snapshot.serverTime);
  const agents = new Map(snapshot.agents.map((agent) => [agent.id, { ...agent }]));
  const decisions: Decision[] = [];
  let active = snapshot.tasks.filter((task) => task.active).length;
  let implementerAway = false;

  const queue = [...snapshot.tasks].sort((a, b) => Number(a.status === "BACKLOG") - Number(b.status === "BACKLOG"));
  const initialLength = queue.length;
  const selected: string[] = [];
  for (const [index, task] of queue.entries()) {
    const { latestRun: run, dispatch, next } = task;
    if (task.assigneeKind === "HUMAN" || (task.hold && task.hold.kind !== "AGENT_WAIT")) continue;
    const add = (action: TaskManagementAction["action"], extra: object = {}) => {
      decisions.push({ task, action: { action, expectedStatus: task.status, expectedAssigneeId: task.assigneeId, ...extra } as TaskManagementAction });
    };
    const hold = (reason: string) => add("HOLD", { reason });
    /** Returns true when the agent is away, and tells the owner once that has lasted a while. */
    const waitFor = (agentId: string) => {
      const agent = agents.get(agentId);
      if (!agent?.unavailableReason) return false;
      const since = unavailableSince.get(agentId);
      if (!task.hold && since !== undefined && now - since >= UNAVAILABLE_TIMEOUT_MS) {
        add("HOLD", { reason: `${agent.name} has been unavailable for ${UNAVAILABLE_TIMEOUT_MS / MINUTE} minutes because ${agent.unavailableReason}. Work continues by itself when it is available again.`, waitForAgent: true });
      }
      return true;
    };
    /** The task waits for a hand-over that nobody made yet. */
    const waiting = next !== null && !dispatch;

    // A person paused the run or was asked a question.
    if (run && (run.status === "RUNNING" || (run.status === "PENDING" && run.controlState !== "ACTIVE"))) continue;
    // TaskForge offers a run that waits for a provider limit again by itself.
    if (run?.status === "PENDING" && run.retryAt) continue;
    if (run?.status === "PENDING" && !waiting) {
      const since = Math.max(Date.parse(run.updatedAt), dispatch ? Date.parse(dispatch.dispatchedAt) : 0);
      if (task.assigneeId && now - since >= START_TIMEOUT_MS) hold(notStarted(agents.get(task.assigneeId)?.name));
      continue;
    }

    if (run && run.status !== "PENDING" && isCurrentStep(task, workflow)) {
      const ended = Date.parse(run.completedAt ?? run.updatedAt);
      if (run.status === "FAILED" && run.attemptCount < run.maxAttempts) {
        if (now - ended >= (run.attemptCount <= 1 ? FIRST_RETRY_MS : LATER_RETRY_MS) && !waitFor(run.agentId!)) add("RETRY", { runId: run.id });
        continue;
      }
      if (!waiting) {
        if (run.status === "FAILED") hold(`The agent run failed ${run.attemptCount} ${run.attemptCount === 1 ? "time" : "times"} and has no attempts left.`);
        else if (now - ended >= HAND_OFF_TIMEOUT_MS) hold(run.status === "CANCELLED" ? "The agent run was cancelled and the task has not moved since." : "The agent run finished, but the task's status did not change.");
        continue;
      }
    } else if (dispatch) {
      if (now - Date.parse(dispatch.dispatchedAt) >= START_TIMEOUT_MS) hold(notStarted(agents.get(dispatch.agentId)?.name));
      continue;
    }

    if (!waiting || (run?.completedAt && now - Date.parse(run.completedAt) < SETTLE_MS)) continue;
    const starting = task.status === "BACKLOG" || task.status === workflow.implementationQueue;
    if (starting && (implementerAway || task.blockedBy.length || active - Number(task.active) >= policy.maxActiveTasks)) continue;
    // Defer at most once. Revisit conflicts in priority order with any spare capacity.
    if (starting && policy.preferDisjointFiles && index < initialLength &&
        (task.fileConflict || sharedPaths(selected, task.expectedFiles ?? []).length)) {
      queue.push(task);
      continue;
    }
    // An unclaimed run is offered again, which does not use another one.
    if (task.runCount >= task.runLimit && run?.status !== "PENDING") { add("REQUEST_RUNS"); continue; }
    if (next.holdReason) { hold(next.holdReason); continue; }
    if (waitFor(next.agentId)) {
      // One alert is enough for the whole queue.
      if (starting) implementerAway = true;
      continue;
    }
    const agent = agents.get(next.agentId);
    if (agent && agent.maxConcurrency !== null && agent.busyTasks >= agent.maxConcurrency) continue;
    add("DISPATCH");
    if (starting && policy.preferDisjointFiles) selected.push(...task.expectedFiles ?? []);
    if (agent) agent.busyTasks += 1;
    if (!task.active) active += 1;
  }
  return decisions;
}

const notStarted = (name = "The agent") => `${name} did not start within ${START_TIMEOUT_MS / MINUTE} minutes. Check that its runner is running.`;

/** Whether the latest run belongs to the step the task is in now, rather than to an earlier one. */
function isCurrentStep({ status, assigneeId, dispatch, latestRun: run }: ManagementTask, workflow: ManagementSnapshot["workflow"]) {
  if (!run?.agentId || run.agentId !== assigneeId) return false;
  if (dispatch) return Date.parse(run.completedAt ?? run.updatedAt) >= Date.parse(dispatch.dispatchedAt);
  const kinds = [
    ...(status === workflow.implementationStart ? ["IMPLEMENTATION"] : []),
    ...(status === workflow.reviewStart ? ["REVIEW", "RE_REVIEW"] : []),
    ...(status === workflow.fixStart ? ["FIX"] : []),
  ];
  return kinds.includes(run.kind);
}
