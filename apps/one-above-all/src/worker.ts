import type { ManagementSnapshot } from "@taskforge/contracts";
import { ApiError, redact, type ManagedProject, type ManagerApi } from "./api.js";
import { decide, type Decision } from "./decide.js";

/** How long TaskForge may keep refusing the same step, for example over a spent budget, before a person is asked. */
export const REFUSAL_TIMEOUT_MS = 15 * 60_000;

/**
 * Runs every project that selected this agent as its manager. TaskForge holds all state. The maps only time
 * how long something has lasted, so a restart starts those clocks again and loses nothing else.
 */
export class Manager {
  private userId: string | null = null;
  private readonly unavailable = new Map<string, Map<string, number>>();
  private readonly refusals = new Map<string, Map<string, number>>();
  private readonly problems = new Map<string, string>();

  constructor(private readonly api: ManagerApi, private readonly log: (message: string) => void) {}

  /** Returns false when something could not be checked. */
  async runCycle(signal?: AbortSignal): Promise<boolean> {
    let projects: ManagedProject[];
    try {
      this.userId ??= await this.api.me();
      projects = (await this.api.projects()).filter((project) => project.managementPolicy?.managerAgentId === this.userId);
      this.solved("TaskForge");
    } catch (error) {
      this.problem("TaskForge", error);
      return false;
    }
    let ok = true;
    for (const project of projects) {
      if (signal?.aborted) break;
      try {
        await this.manage(project, signal);
        this.solved(project.key);
      } catch (error) {
        // One broken project must not stop the others.
        this.problem(project.key, error);
        ok = false;
      }
    }
    return ok;
  }

  async run(pollIntervalMs: number, signal: AbortSignal) {
    while (!signal.aborted) {
      await this.runCycle(signal);
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, pollIntervalMs);
        signal.addEventListener("abort", done);
      });
    }
  }

  private async manage(project: ManagedProject, signal?: AbortSignal) {
    const snapshot = await this.api.snapshot(project.id);
    const now = Date.parse(snapshot.serverTime);
    const refused = new Map<string, number>();
    const before = this.refusals.get(project.id);
    this.refusals.set(project.id, refused);
    for (const decision of decide(snapshot, this.trackAvailability(project.id, snapshot, now))) {
      if (signal?.aborted) return;
      const { task, action } = decision;
      const label = `${project.key}-${task.number}`;
      const key = `${task.id}:${action.action}:${task.status}:${task.assigneeId}`;
      try {
        await this.api.act(task.id, action);
        this.log(`${label}: ${describe(decision, snapshot)}`);
      } catch (error) {
        if (!(error instanceof ApiError) || !error.refused) throw error;
        // Usually the task just changed and the next cycle sees that. A lasting refusal needs a person.
        const since = before?.get(key) ?? now;
        refused.set(key, since);
        if (since === now) this.log(`${label}: ${action.action} was refused: ${redact(error.message)}`);
        if (now - since >= REFUSAL_TIMEOUT_MS && action.action !== "HOLD") {
          await this.api.act(task.id, { action: "HOLD", expectedStatus: action.expectedStatus, expectedAssigneeId: action.expectedAssigneeId, reason: `The next step could not start: ${redact(error.message)}`.slice(0, 500) })
            .catch((reason: unknown) => { if (!(reason instanceof ApiError) || !reason.refused) throw reason; });
        }
      }
    }
  }

  private trackAvailability(projectId: string, snapshot: ManagementSnapshot, now: number) {
    const before = this.unavailable.get(projectId);
    const current = new Map(snapshot.agents.filter((agent) => agent.unavailableReason).map((agent) => [agent.id, before?.get(agent.id) ?? now]));
    this.unavailable.set(projectId, current);
    return current;
  }

  /** Report each problem once, not on every cycle. */
  private problem(scope: string, error: unknown) {
    const message = redact(error instanceof Error ? error.message : "Unknown error");
    if (this.problems.get(scope) !== message) this.log(`${scope}: ${message}`);
    this.problems.set(scope, message);
  }

  private solved(scope: string) {
    if (this.problems.delete(scope)) this.log(`${scope}: working again`);
  }
}

function describe({ task, action }: Decision, snapshot: ManagementSnapshot) {
  if (action.action === "DISPATCH") return `handed ${task.next!.kind} to ${snapshot.agents.find((agent) => agent.id === task.next!.agentId)?.name ?? "its agent"}`;
  if (action.action === "RETRY") return "retried the failed run";
  if (action.action === "REQUEST_RUNS") return "asked the owner for more agent runs";
  return `alerted the owner: ${redact(action.reason)}`;
}
