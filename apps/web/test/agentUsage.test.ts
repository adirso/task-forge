import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentBudget, AgentUsageReport, AgentUsageTotals } from "@taskforge/contracts";
import { budgetInput, budgetProgress, budgetTotals, formatAgentUsage, usageFigures } from "../src/lib/agentUsage.js";

const totals = (values: Partial<AgentUsageTotals> = {}): AgentUsageTotals => ({ inputTokens: 10_000, outputTokens: 2_345, totalTokens: 12_345, costMicros: 1_250_000, toolCalls: 9, runtimeMs: 10_600, retries: 1, forcedCycles: 0, runCount: 2, eventCount: 3, tokenEvents: 3, costEvents: 3, toolCallEvents: 3, ...values });
const budget = (values: Partial<AgentBudget> = {}): AgentBudget => ({ id: "b", projectId: "p", scope: "PROJECT", scopeId: "p", action: "BLOCK", limits: { totalTokens: 24_690, costMicros: 1_000_000 }, createdAt: "", updatedAt: "", ...values });

test("dashboard agent usage is formatted deterministically", () => {
  assert.equal(formatAgentUsage(totals()), "12,345 tokens · $1.25 · 11s · 9 tools");
});

test("usage no provider reported is unavailable, not zero", () => {
  assert.equal(formatAgentUsage(totals({ totalTokens: 0, costMicros: 0, toolCalls: 0, tokenEvents: 0, costEvents: 0, toolCallEvents: 0 })), "tokens unavailable · cost unavailable · 11s · tools unavailable");
  assert.equal(formatAgentUsage(totals({ eventCount: 0, tokenEvents: 0, costEvents: 0, toolCallEvents: 0, runtimeMs: 0 })), "no agent runs yet");
});

test("figures explain partly reported usage and keep a reported zero", () => {
  const figures = usageFigures(totals({ costMicros: 0, costEvents: 1, toolCalls: 0, toolCallEvents: 0 }));
  assert.deepEqual(figures.map(({ label, value, note }) => [label, value, note]), [
    ["Tokens", "12,345", "10,000 in · 2,345 out"],
    ["Cost", "$0.00", "Reported by 1 of 3 attempts"],
    ["Agent runtime", "11s", "2 runs"],
    ["Tool calls", "Unavailable", "Not reported by the provider"],
  ]);
  assert.equal(usageFigures(totals({ costMicros: 1_200 }))[1]!.value, "$0.0012");
});

test("budget progress marks reached limits and warns when usage is missing", () => {
  const rows = budgetProgress(budget(), totals({ costEvents: 1 }));
  assert.deepEqual(rows.map((row) => [row.label, row.used, row.limit, row.percent, row.reached, row.missing]), [
    ["Tokens", "12,345", "24,690", 50, false, 0],
    ["Cost", "$1.25", "$1.00", 100, true, 2],
  ]);
  assert.equal(budgetProgress(budget(), totals({ costMicros: 0, costEvents: 0 }))[1]!.used, "Unavailable");
});

test("each budget is measured against its own scope", () => {
  const report = { total: totals(), byPhase: [{ key: "phase", ...totals({ totalTokens: 7 }) }], byTask: [{ key: "task", ...totals({ totalTokens: 3 }) }] } as AgentUsageReport;
  assert.equal(budgetTotals(report, budget()).totalTokens, 12_345);
  assert.equal(budgetTotals(report, budget({ scope: "PHASE", scopeId: "phase" })).totalTokens, 7);
  assert.equal(budgetTotals(report, budget({ scope: "TASK", scopeId: "task" })).totalTokens, 3);
  assert.equal(budgetTotals(report, budget({ scope: "TASK", scopeId: "unused" })).eventCount, 0);
});

test("budget form values convert to stored units and need at least one limit", () => {
  const empty = { totalTokens: "", costMicros: "", toolCalls: "", runtimeMs: "", retries: "", forcedCycles: "" };
  assert.deepEqual(budgetInput({ ...empty, totalTokens: "5000", costMicros: "2.50", runtimeMs: "90" }), { totalTokens: 5000, costMicros: 2_500_000, runtimeMs: 5_400_000 });
  assert.equal(budgetInput(empty), null);
  assert.equal(budgetInput({ ...empty, totalTokens: "0" }), null);
});
