import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentPerformanceRow } from "@taskforge/contracts";
import { PERFORMANCE_METRICS, performanceRange } from "../src/lib/agentPerformance";

const row: AgentPerformanceRow = { key: "a", name: "Ada", approvedTasks: 3, firstPassRate: 2 / 3, averageFixRounds: 0.6667, timedTasks: 1, medianApprovalMs: 90 * 60_000, finishedRuns: 8, failedRuns: 2, failedRunRate: 0.25, finishedTasks: 4, costedTasks: 2, averageCostMicros: 1_250_000 };
const cells = (value: AgentPerformanceRow) => Object.fromEntries(PERFORMANCE_METRICS.map((metric) => [metric.key, [metric.value(value), metric.sample(value)]]));

test("every metric shows its value and sample size", () => {
  assert.deepEqual(cells(row), {
    firstPass: ["67%", "3 approved tasks"],
    fixRounds: ["0.7", "3 approved tasks"],
    failedRuns: ["25%", "2 of 8 runs"],
    approvalTime: ["1h 30m", "1 approved task"],
    cost: ["$1.25", "2 of 4 finished tasks"],
  });
});

test("missing data is unavailable and a real zero stays zero", () => {
  const none = cells({ ...row, approvedTasks: 0, firstPassRate: null, averageFixRounds: null, timedTasks: 0, medianApprovalMs: null, finishedRuns: 0, failedRuns: 0, failedRunRate: null, costedTasks: 0, averageCostMicros: null });
  for (const [value] of Object.values(none)) assert.equal(value, "Unavailable");
  assert.equal(none.cost![1], "0 of 4 finished tasks");
  const zero = cells({ ...row, firstPassRate: 0, averageFixRounds: 0, failedRunRate: 0, averageCostMicros: 0 });
  assert.deepEqual([zero.firstPass![0], zero.fixRounds![0], zero.failedRuns![0], zero.cost![0]], ["0%", "0", "0%", "$0.00"]);
});

test("long approval times are shown in days", () => {
  const time = (medianApprovalMs: number) => PERFORMANCE_METRICS.find((metric) => metric.key === "approvalTime")!.value({ ...row, medianApprovalMs });
  assert.deepEqual([time(20_000), time(47 * 3_600_000), time(76 * 3_600_000), time(72 * 3_600_000)], ["Under 1m", "47h", "3d 4h", "3d"]);
});

test("every metric has a written definition", () => {
  for (const metric of PERFORMANCE_METRICS) assert.ok(metric.definition.length > 30, metric.key);
});

test("date ranges cover whole local days", () => {
  const now = new Date(2026, 4, 20, 15, 30);
  assert.deepEqual(performanceRange("all", "", "", now), {});
  assert.deepEqual(performanceRange("30", "", "", now), { from: new Date(2026, 3, 21).toISOString() }, "today and the 29 days before it");
  assert.deepEqual(performanceRange("custom", "2026-05-01", "2026-05-03", now), { from: new Date(2026, 4, 1).toISOString(), to: new Date(2026, 4, 4).toISOString() }, "the last day is included");
  assert.deepEqual(performanceRange("custom", "", "2026-05-03", now), { to: new Date(2026, 4, 4).toISOString() });
  assert.equal(performanceRange("custom", "2026-05-04", "2026-05-03", now), null);
});
