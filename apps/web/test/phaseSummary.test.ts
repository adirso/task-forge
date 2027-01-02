import assert from "node:assert/strict";
import test from "node:test";
import type { PhaseSummary } from "@taskforge/contracts";
import { alertSubject } from "../src/lib/alerts.js";
import { projectPhasesHref } from "../src/lib/dashboardNav.js";
import { phaseFigures } from "../src/lib/phaseSummary.js";

const phase: PhaseSummary = { id: "p", number: 3, goal: "Ship", shippedTasks: 7, cancelledTasks: 1, pullRequests: 6, mergedPullRequests: 5, agentRuns: 4, totalTokens: 12_500, tokenRuns: 4, costMicros: 2_500_000, costRuns: 3, managed: false, nextPhase: null };
const figure = (label: string, input: Partial<PhaseSummary> = {}) => phaseFigures({ ...phase, ...input }).find((item) => item.label === label);

test("a phase summary shows totals and says when they are incomplete", () => {
  assert.deepEqual(figure("Pull requests"), { label: "Pull requests", value: "6", note: "5 merged" });
  assert.deepEqual(figure("Tokens"), { label: "Tokens", value: "12,500" });
  assert.deepEqual(figure("Cost"), { label: "Cost", value: "$2.50", note: "From 3 of 4 runs" });
});

test("a value nobody reported is unknown, and a reported zero stays zero", () => {
  assert.deepEqual(figure("Cost", { costMicros: null, costRuns: 0 }), { label: "Cost", value: "Unknown", note: "Not reported" });
  assert.deepEqual(figure("Tokens", { agentRuns: 0, totalTokens: null, tokenRuns: 0 }), { label: "Tokens", value: "Unknown", note: "No agent runs" });
  assert.deepEqual(figure("Cost", { costMicros: 0, costRuns: 4 }), { label: "Cost", value: "$0.00" });
});

test("alerts and links name the phase", () => {
  assert.equal(alertSubject({ projectKey: "TAS", taskNumber: null, phaseNumber: 3 }), "TAS Phase 3");
  assert.equal(alertSubject({ projectKey: "TAS", taskNumber: 12, phaseNumber: null }), "TAS-12");
  assert.equal(projectPhasesHref("http://localhost/?view=inbox", "TAS"), "http://localhost/?project=TAS&view=phases");
});
