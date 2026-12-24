import type { AgentPerformanceReport, AgentPerformanceRow, AgentWorkflow, TaskStatus } from "@taskforge/contracts";
import type { AgentRunEntity } from "./models.js";

/** Everything recorded for one project. History and status changes are in time order. */
export interface AgentPerformanceData {
  workflow: AgentWorkflow | null;
  agents: Array<{ id: string; name: string }>;
  tasks: Array<{ id: string; status: TaskStatus; updatedAt: string }>;
  history: Array<{ taskId: string; status: TaskStatus; enteredAt: string; exitedAt: string | null }>;
  statusChanges: Array<{ taskId: string; actorId: string; status: TaskStatus; createdAt: string }>;
  runs: Array<Pick<AgentRunEntity, "id" | "taskId" | "kind" | "status" | "attemptCount" | "createdAt" | "completedAt"> & { agentId: string | null; model: string | null }>;
  usage: Array<{ runId: string; model: string; events: number; costEvents: number; costMicros: number }>;
}
type Run = AgentPerformanceData["runs"][number];

/** Smithy's label when no model is configured for a provider. */
const UNKNOWN_MODEL = "unspecified";

interface Tally { fixRounds: number[]; approvalMs: number[]; costs: number[]; finishedTasks: number; finishedRuns: number; failedRuns: number }

function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}
const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : mean(sorted.slice(middle - 1, middle + 1));
}

/**
 * Compare agents and models. Each task counts once, for whoever did the work that first went to
 * review, so a later escalation neither hides the first result nor counts against the rescuer.
 * Runs count for whoever ran them. The definitions people read are in docs/AGENT_DELIVERY.md.
 */
export function compareAgents(data: AgentPerformanceData, range: { from?: string; to?: string }): AgentPerformanceReport {
  const [from, to] = [range.from ? Date.parse(range.from) : -Infinity, range.to ? Date.parse(range.to) : Infinity];
  const inRange = (at: string | null | undefined): at is string => Boolean(at) && Date.parse(at!) >= from && Date.parse(at!) < to;
  const { workflow } = data;
  const started = new Set<TaskStatus>(["IN_PROGRESS", ...(workflow ? [workflow.implementationStart] : [])]);
  const inReview = new Set<TaskStatus>(["READY_FOR_REVIEW", "IN_REVIEW", ...(workflow ? [workflow.reviewHandoff, workflow.reviewStart] : [])]);
  for (const status of started) inReview.delete(status);
  const fixNeeded = new Set<TaskStatus>(["FIX_NEEDED", ...(workflow ? [workflow.fixNeeded] : [])]);
  const approved = new Set<TaskStatus>(["APPROVED", ...(workflow ? [workflow.approved] : [])]);

  const names = new Map(data.agents.map((agent) => [agent.id, agent.name]));
  const history = groupBy(data.history, (entry) => entry.taskId);
  const statusChanges = groupBy(data.statusChanges, (change) => change.taskId);
  const runs = groupBy(data.runs, (run) => run.taskId);
  const usage = groupBy(data.usage, (entry) => entry.runId);

  const agents = new Map<string | null, Tally>();
  const models = new Map<string | null, Tally>();
  const tallies = (agentId: string, model: string | null) => ([[agents, agentId], [models, model]] as const).map(([group, key]) => {
    const tally = group.get(key) ?? { fixRounds: [], approvalMs: [], costs: [], finishedTasks: 0, finishedRuns: 0, failedRuns: 0 };
    group.set(key, tally);
    return tally;
  });
  const modelOf = (run: Run) => run.model ?? usage.get(run.id)?.find((entry) => entry.model !== UNKNOWN_MODEL)?.model ?? null;

  /** What the whole task cost, or null unless every attempt that ran reported a cost. */
  function taskCost(taskRuns: Run[]) {
    const attempted = taskRuns.filter((run) => run.attemptCount > 0);
    let total = 0;
    for (const run of attempted) {
      const entries = usage.get(run.id) ?? [];
      const events = entries.reduce((sum, entry) => sum + entry.events, 0);
      if (events < run.attemptCount || entries.some((entry) => entry.costEvents < entry.events)) return null;
      total += entries.reduce((sum, entry) => sum + entry.costMicros, 0);
    }
    return attempted.length ? total : null;
  }

  for (const run of data.runs) {
    if (!run.agentId || !names.has(run.agentId) || !["SUCCEEDED", "FAILED"].includes(run.status) || !inRange(run.completedAt)) continue;
    for (const tally of tallies(run.agentId, modelOf(run))) {
      tally.finishedRuns++;
      if (run.status === "FAILED") tally.failedRuns++;
    }
  }

  let uncreditedTasks = 0;
  for (const task of data.tasks) {
    const entries = history.get(task.id) ?? [];
    const last = entries.at(-1);
    const changes = statusChanges.get(task.id) ?? [];
    // DONE has no history entry of its own: it is when the last tracked status ended.
    const finishedAt = task.status === "DONE" ? last?.exitedAt ?? changes.filter((change) => change.status === "DONE").at(-1)?.createdAt ?? task.updatedAt : null;
    const review = entries.findIndex((entry) => inReview.has(entry.status));
    const fixes = entries.flatMap((entry, index) => review >= 0 && index > review && fixNeeded.has(entry.status) ? [index] : []);
    const lastingApproval = entries.find((entry, index) => index > (fixes.at(-1) ?? -1) && approved.has(entry.status))?.enteredAt;
    const approvedAt = lastingApproval ?? (review >= 0 ? finishedAt : null);
    const [wasApproved, wasFinished] = [inRange(approvedAt), inRange(finishedAt)];
    if (!wasApproved && !wasFinished) continue;

    const taskRuns = runs.get(task.id) ?? [];
    const deliveredAt = Date.parse(entries[review]?.enteredAt ?? approvedAt ?? finishedAt!);
    const delivery = taskRuns.filter((run) => run.kind === "IMPLEMENTATION" && run.status === "SUCCEEDED" && run.agentId && Date.parse(run.createdAt) <= deliveredAt)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
    const agentId = delivery?.agentId ?? changes.find((change) => inReview.has(change.status))?.actorId;
    if (!agentId || !names.has(agentId)) { uncreditedTasks++; continue; }

    const startedAt = entries.find((entry) => started.has(entry.status))?.enteredAt;
    const cost = wasFinished ? taskCost(taskRuns) : null;
    for (const tally of tallies(agentId, delivery ? modelOf(delivery) : null)) {
      if (wasApproved) {
        tally.fixRounds.push(fixes.length);
        if (startedAt && Date.parse(startedAt) <= Date.parse(approvedAt!)) tally.approvalMs.push(Date.parse(approvedAt!) - Date.parse(startedAt));
      }
      if (wasFinished) tally.finishedTasks++;
      if (cost !== null) tally.costs.push(cost);
    }
  }

  const rows = (group: Map<string | null, Tally>, nameOf: (key: string) => string) => [...group].map(([key, tally]): AgentPerformanceRow => {
    const cost = mean(tally.costs);
    return {
      key, name: key === null ? null : nameOf(key),
      approvedTasks: tally.fixRounds.length,
      firstPassRate: mean(tally.fixRounds.map((rounds) => rounds === 0 ? 1 : 0)),
      averageFixRounds: mean(tally.fixRounds),
      timedTasks: tally.approvalMs.length,
      medianApprovalMs: median(tally.approvalMs),
      finishedRuns: tally.finishedRuns,
      failedRuns: tally.failedRuns,
      failedRunRate: tally.finishedRuns ? tally.failedRuns / tally.finishedRuns : null,
      finishedTasks: tally.finishedTasks,
      costedTasks: tally.costs.length,
      averageCostMicros: cost === null ? null : Math.round(cost),
    };
  }).sort((a, b) => Number(a.key === null) - Number(b.key === null) || b.approvedTasks - a.approvedTasks || b.finishedRuns - a.finishedRuns || a.name!.localeCompare(b.name!));

  return { agents: rows(agents, (id) => names.get(id)!), models: rows(models, (model) => model), uncreditedTasks };
}
