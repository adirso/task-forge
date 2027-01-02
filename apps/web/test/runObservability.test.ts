import assert from "node:assert/strict";
import test from "node:test";
import { formatCountdown, formatNextAttempt, getRunHealth, inactivityLabel, latestRunLog, runModelLabel, runIsWaitingForInput, runLogs } from "../src/lib/runObservability.js";
import type { AgentLog, AgentRun } from "../src/lib/api.js";

const now = Date.parse("2026-08-25T12:00:00.000Z");
const run = (overrides: Partial<AgentRun> = {}): AgentRun => ({ id: "run-1", taskId: "task-1", projectId: "project-1", requestedById: "agent-1", executedById: "agent-1", kind: "IMPLEMENTATION", status: "RUNNING", controlState: "ACTIVE", controlVersion: 1, assignedAgentId: "agent-1", inputRequest: null, inputResponse: null, inputRequestedAt: null, inputAnsweredAt: null, takeoverById: null, attemptCount: 1, maxAttempts: 3, leaseOwner: "smithy", leaseExpiresAt: "2026-08-25T12:02:00.000Z", heartbeatAt: "2026-08-25T11:59:30.000Z", timeoutAt: "2026-08-25T12:10:00.000Z", lastError: null, createdAt: "2026-08-25T11:58:00.000Z", updatedAt: "2026-08-25T11:59:30.000Z", completedAt: null, ...overrides });
const log = (content: string, sequence: number): AgentLog => ({ id: `log-${sequence}`, taskId: "task-1", runId: "run-1", provider: "codex", stream: "stdout", category: "output", sequence, eventId: null, content, createdAt: `2026-08-25T11:${59 - sequence}:00.000Z` });

test("activity age ignores fresh heartbeats, warnings and other runs", () => {
  const logs = [log("working", 1), { ...log("warning", 0), stream: "system" as const }, { ...log("busy", 0), runId: "other" }];
  assert.equal(inactivityLabel(run(), logs, now), "No activity for 2 minutes");
  assert.equal(inactivityLabel(run(), [], now), "No activity for 2 minutes");
  assert.equal(inactivityLabel(run(), [log("done", 0)], now), "No activity for 1 minute");
  assert.equal(inactivityLabel(run({ status: "FAILED" }), logs, now), null);
});

test("classifies active and waiting-for-input runs", () => {
  assert.equal(getRunHealth(run(), now).kind, "LIVE");
  assert.deepEqual(getRunHealth(run({ controlState: "PAUSED" }), now), { kind: "PAUSED", label: "Paused", detail: "Paused by an operator", stale: false });
  assert.equal(getRunHealth(run({ controlState: "WAITING_FOR_INPUT", inputRequest: "Choose a region" }), now).detail, "Choose a region");
  assert.equal(getRunHealth(run({ heartbeatAt: "2026-08-25T11:57:00.000Z" }), now).kind, "STALE");
  assert.equal(runIsWaitingForInput(log("Waiting for permission to continue", 1)), true);
});

test("classifies timeout, failure, and completion states", () => {
  assert.equal(getRunHealth(run({ timeoutAt: "2026-08-25T11:59:00.000Z" }), now).kind, "TIMED_OUT");
  assert.equal(getRunHealth(run({ status: "FAILED", lastError: "Provider exited" }), now).kind, "FAILED");
  assert.equal(getRunHealth(run({ status: "SUCCEEDED" }), now).kind, "COMPLETED");
  assert.equal(formatCountdown("2026-08-25T12:01:00.000Z", now), "1m remaining");
});

test("shows why a run waits for a provider limit and when it continues", () => {
  const health = getRunHealth(run({ status: "PENDING", retryAt: "2026-08-25T12:12:00.000Z", retryReason: "Usage limit reached.", timeoutAt: "2026-08-25T11:00:00.000Z" }), now);
  assert.equal(health.label, "Waiting for provider limit");
  assert.match(health.detail, /^Next attempt at .+ \(in 12m\)\. Usage limit reached\.$/);
  assert.equal(health.stale, false);
  assert.equal(formatNextAttempt("2026-08-25T11:59:00.000Z", now), "in a moment");
  assert.match(formatNextAttempt("2026-08-27T12:00:00.000Z", now), /27.*in 48h 0m/);
});

test("shows why a repair is scheduled and when it starts", () => {
  const repair = { status: "PENDING", retryAt: "2026-08-25T12:05:00.000Z", repairKind: "CHECKS", repairReason: "Required checks failed." } as const;
  const health = getRunHealth(run(repair), now);
  assert.equal(health.label, "Repair scheduled");
  assert.match(health.detail, /^Next attempt at .+ \(in 5m\)\. Required checks failed\.$/);
  assert.equal(getRunHealth(run({ ...repair, retryReason: "Usage limit reached." }), now).label, "Waiting for provider limit");
});

test("selects the latest provider output for a run", () => {
  assert.equal(latestRunLog([log("first", 1), log("latest", 2)], "run-1")?.content, "latest");
  assert.deepEqual(runLogs([log("first", 1), log("latest", 2)], "run-1").map((item) => item.sequence), [2, 1]);
  assert.equal(latestRunLog([log("other", 1)], "run-2"), null);
});

test("names the model a run used, or the one it was asked to use", () => {
  assert.equal(runModelLabel(run()), null);
  assert.equal(runModelLabel(run({ model: "cheap-1", requestedModel: "strong-1" })), "Model cheap-1");
  assert.equal(runModelLabel(run({ model: null, requestedModel: "strong-1" })), "Model strong-1 requested");
  assert.equal(runModelLabel(run({ model: null, escalationStatus: "ESCALATED" })), "Model not reported");
  assert.equal(runModelLabel(run({ status: "PENDING", model: null, escalationStatus: "ESCALATED" })), null);
});
