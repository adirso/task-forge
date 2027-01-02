import type { PhaseSummary } from "@taskforge/contracts";
import { formatCost, plural } from "./agentUsage";

export interface PhaseFigure {
  label: string;
  value: string;
  note?: string;
}

/** What the finished phase delivered. A value no run reported is unknown, never zero. */
export function phaseFigures(phase: PhaseSummary): PhaseFigure[] {
  const reported = (label: string, value: string | null, runs: number): PhaseFigure => value === null
    ? { label, value: "Unknown", note: phase.agentRuns ? "Not reported" : "No agent runs" }
    : { label, value, ...(runs < phase.agentRuns ? { note: `From ${runs} of ${plural(phase.agentRuns, "run")}` } : {}) };
  return [
    { label: "Tasks shipped", value: phase.shippedTasks.toLocaleString("en-US") },
    { label: "Tasks cancelled", value: phase.cancelledTasks.toLocaleString("en-US") },
    { label: "Pull requests", value: phase.pullRequests.toLocaleString("en-US"), ...(phase.pullRequests ? { note: `${phase.mergedPullRequests} merged` } : {}) },
    { label: "Agent runs", value: phase.agentRuns.toLocaleString("en-US") },
    reported("Tokens", phase.totalTokens === null ? null : phase.totalTokens.toLocaleString("en-US"), phase.tokenRuns),
    reported("Cost", phase.costMicros === null ? null : formatCost(phase.costMicros), phase.costRuns),
  ];
}
