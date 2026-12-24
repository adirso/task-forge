import type { AgentPerformanceRow } from "@taskforge/contracts";
import { formatCost, plural } from "./agentUsage";
import { formatDuration } from "./projectDashboard";

export const PERFORMANCE_RANGES = { "7": "Last 7 days", "30": "Last 30 days", "90": "Last 90 days", all: "All time", custom: "Custom dates" } as const;
export type PerformanceRange = keyof typeof PERFORMANCE_RANGES;

const known = (value: number | null, format: (value: number) => string) => value === null ? "Unavailable" : format(value);
const percent = (value: number) => `${Math.round(value * 100)}%`;
function elapsed(ms: number) {
  if (ms < 60_000) return "Under 1m";
  const hours = Math.round(ms / 3_600_000);
  if (hours < 48) return formatDuration(ms / 1000);
  return `${Math.floor(hours / 24)}d ${hours % 24}h`.replace(/ 0h$/, "");
}

export interface PerformanceMetric { key: string; label: string; definition: string; value: (row: AgentPerformanceRow) => string; sample: (row: AgentPerformanceRow) => string }
/** Keep these definitions in step with docs/AGENT_DELIVERY.md and the calculation in the API. */
export const PERFORMANCE_METRICS: readonly PerformanceMetric[] = [
  {
    key: "firstPass", label: "First-pass approval",
    definition: "Share of approved tasks where review never asked for a fix. A reviewed task that goes straight to Done counts as approved.",
    value: (row) => known(row.firstPassRate, percent), sample: (row) => plural(row.approvedTasks, "approved task"),
  },
  {
    key: "fixRounds", label: "Fix rounds",
    definition: "Average number of times an approved task was sent back with Fix needed.",
    value: (row) => known(row.averageFixRounds, (value) => String(Math.round(value * 10) / 10)), sample: (row) => plural(row.approvedTasks, "approved task"),
  },
  {
    key: "failedRuns", label: "Failed runs",
    definition: "Share of completed runs that failed, including reviews and fixes. A run that succeeds after a retry is not a failure. Cancelled runs are left out.",
    value: (row) => known(row.failedRunRate, percent), sample: (row) => `${row.failedRuns} of ${plural(row.finishedRuns, "run")}`,
  },
  {
    key: "approvalTime", label: "Time to approval",
    definition: "Median time from when work first started to its final approval, including time spent waiting.",
    value: (row) => known(row.medianApprovalMs, elapsed), sample: (row) => plural(row.timedTasks, "approved task"),
  },
  {
    key: "cost", label: "Cost per finished task",
    definition: "Average cost of all runs on a finished task, including reviews and fixes by other agents. Only tasks where every attempt reported a cost are counted.",
    value: (row) => known(row.averageCostMicros, formatCost), sample: (row) => `${row.costedTasks} of ${plural(row.finishedTasks, "finished task")}`,
  },
];

/** The API range for the chosen dates in local time, or null when the custom dates are reversed. */
export function performanceRange(range: PerformanceRange, first: string, last: string, now = new Date()): { from?: string; to?: string } | null {
  if (range === "all") return {};
  if (range !== "custom") return { from: new Date(now.getFullYear(), now.getMonth(), now.getDate() - Number(range) + 1).toISOString() };
  if (first && last && first > last) return null;
  const midnight = (date: string, addDays: number) => { const [year, month, day] = date.split("-").map(Number) as [number, number, number]; return new Date(year, month - 1, day + addDays).toISOString(); };
  return { ...(first ? { from: midnight(first, 0) } : {}), ...(last ? { to: midnight(last, 1) } : {}) };
}
