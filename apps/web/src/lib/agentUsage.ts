import type { AgentBudget, AgentBudgetAction, AgentBudgetLimits, AgentUsageReport, AgentUsageTotals } from "@taskforge/contracts";

export type BudgetLimitKey = keyof AgentBudgetLimits;
export type BudgetForm = Record<BudgetLimitKey, string>;

const count = (value: number) => value.toLocaleString("en-US");
export const plural = (value: number, word: string) => `${count(value)} ${word}${value === 1 ? "" : "s"}`;
export function formatCost(micros: number) {
  const dollars = micros / 1_000_000;
  return `$${dollars > 0 && dollars < 0.01 ? dollars.toFixed(4) : dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function runtime(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Limits in form order. `scale` converts what people type into the stored unit. */
export const BUDGET_LIMITS: ReadonlyArray<{ key: BudgetLimitKey; label: string; field: string; step: string; scale: number; format: (value: number) => string; reports?: "tokenEvents" | "costEvents" | "toolCallEvents" }> = [
  { key: "totalTokens", label: "Tokens", field: "Tokens", step: "1", scale: 1, format: count, reports: "tokenEvents" },
  { key: "costMicros", label: "Cost", field: "Cost (USD)", step: "any", scale: 1_000_000, format: formatCost, reports: "costEvents" },
  { key: "runtimeMs", label: "Agent runtime", field: "Runtime (minutes)", step: "any", scale: 60_000, format: runtime },
  { key: "toolCalls", label: "Tool calls", field: "Tool calls", step: "1", scale: 1, format: count, reports: "toolCallEvents" },
  { key: "retries", label: "Retries", field: "Retries", step: "1", scale: 1, format: count },
  { key: "forcedCycles", label: "Extra cycles", field: "Extra delivery cycles", step: "1", scale: 1, format: count },
];

export const BUDGET_ACTIONS: Record<AgentBudgetAction, { label: string; description: string }> = {
  WARN: { label: "Warn", description: "Records a warning. Agents keep working." },
  PAUSE: { label: "Pause", description: "Pauses the run that reaches the limit and stops new runs." },
  BLOCK: { label: "Block", description: "Lets the current run finish, then stops new runs." },
};

const NO_USAGE: AgentUsageTotals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costMicros: 0, toolCalls: 0, runtimeMs: 0, retries: 0, forcedCycles: 0, runCount: 0, eventCount: 0, tokenEvents: 0, costEvents: 0, toolCallEvents: 0 };

export function formatAgentUsage(usage: AgentUsageTotals) {
  if (!usage.eventCount) return "no agent runs yet";
  return [
    usage.tokenEvents ? `${count(usage.totalTokens)} tokens` : "tokens unavailable",
    usage.costEvents ? formatCost(usage.costMicros) : "cost unavailable",
    runtime(usage.runtimeMs),
    usage.toolCallEvents ? `${count(usage.toolCalls)} tools` : "tools unavailable",
  ].join(" · ");
}

export function usageFigures(usage: AgentUsageTotals) {
  const reported = (label: string, events: number, value: string, detail: string) => ({
    label,
    value: events ? value : "Unavailable",
    note: !events ? "Not reported by the provider" : events < usage.eventCount ? `Reported by ${count(events)} of ${plural(usage.eventCount, "attempt")}` : detail,
  });
  return [
    reported("Tokens", usage.tokenEvents, count(usage.totalTokens), `${count(usage.inputTokens)} in · ${count(usage.outputTokens)} out`),
    reported("Cost", usage.costEvents, formatCost(usage.costMicros), "As reported by the provider"),
    { label: "Agent runtime", value: runtime(usage.runtimeMs), note: plural(usage.runCount, "run") },
    reported("Tool calls", usage.toolCallEvents, count(usage.toolCalls), "As reported by the provider"),
  ];
}

export function budgetTotals(report: Pick<AgentUsageReport, "total" | "byPhase" | "byTask">, budget: Pick<AgentBudget, "scope" | "scopeId">): AgentUsageTotals {
  if (budget.scope === "PROJECT") return report.total;
  return (budget.scope === "PHASE" ? report.byPhase : report.byTask).find((item) => item.key === budget.scopeId) ?? NO_USAGE;
}

/** `missing` counts attempts that did not report the value, which the limit therefore cannot see. */
export function budgetProgress(budget: Pick<AgentBudget, "limits">, usage: AgentUsageTotals) {
  return BUDGET_LIMITS.flatMap(({ key, label, format, reports }) => {
    const limit = budget.limits[key];
    if (limit === undefined) return [];
    const missing = reports ? usage.eventCount - usage[reports] : 0;
    return [{ key, label, used: missing && missing === usage.eventCount ? "Unavailable" : format(usage[key]), limit: format(limit), percent: Math.min(100, Math.floor((usage[key] / limit) * 100)), reached: usage[key] >= limit, missing }];
  });
}

export function budgetForm(limits: AgentBudgetLimits = {}): BudgetForm {
  return Object.fromEntries(BUDGET_LIMITS.map(({ key, scale }) => [key, limits[key] === undefined ? "" : String(limits[key]! / scale)])) as BudgetForm;
}

/** Stored limits for the form, or null when it holds no usable limit. */
export function budgetInput(form: BudgetForm): AgentBudgetLimits | null {
  const limits: AgentBudgetLimits = {};
  for (const { key, scale } of BUDGET_LIMITS) {
    const value = Math.round(Number(form[key]) * scale);
    if (form[key].trim() && Number.isSafeInteger(value) && value > 0) limits[key] = value;
  }
  return Object.keys(limits).length ? limits : null;
}
