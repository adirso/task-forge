import assert from "node:assert/strict";
import test from "node:test";
import type { MergeReadiness, TaskGate } from "@taskforge/contracts";
import { MERGE_WORKER_LATE_MS, mergeGateView } from "../src/lib/mergeGate.ts";

const at = "2026-01-01T12:00:00.000Z";
const now = Date.parse(at);
const gate = (change: Partial<TaskGate> = {}) => ({ headSha: "a".repeat(40), mergeStatus: null, mergeError: null, mergeStartedAt: null, updatedAt: at, ...change }) as TaskGate;
const ready: MergeReadiness = { blockers: [], failingChecks: [], pendingChecks: [], approvalCount: 1, requiredApprovalCount: 1 };

test("a merge can be authorized while checks run, but not while one fails or a rule is unmet", () => {
  assert.equal(mergeGateView(gate(), ready, now).action, "AUTHORIZE");
  assert.equal(mergeGateView(gate(), { ...ready, pendingChecks: ["Quality"] }, now).action, "AUTHORIZE");
  const failing = mergeGateView(gate(), { ...ready, failingChecks: ["Quality"] }, now);
  assert.deepEqual([failing.action, failing.label, failing.message], [null, "Checks failing", "Failing: Quality."]);
  assert.equal(mergeGateView(gate(), { ...ready, blockers: ["Needs approval"] }, now).action, null);
  assert.equal(mergeGateView(null, null, now).label, "No CI results");
});

test("an authorized merge is never shown as merged before GitHub confirms it", () => {
  for (const mergeStatus of ["AUTHORIZED", "MERGING"] as const) {
    const view = mergeGateView(gate({ mergeStatus, mergeStartedAt: at }), ready, now);
    assert.deepEqual([view.tone, view.action], ["waiting", null]);
    assert.doesNotMatch(view.message, /Check that the Merge Worker is running/);
    assert.match(mergeGateView(gate({ mergeStatus, mergeStartedAt: at }), ready, now + MERGE_WORKER_LATE_MS + 1).message, /Check that the Merge Worker is running/);
  }
  assert.match(mergeGateView(gate({ mergeStatus: "AUTHORIZED" }), { ...ready, pendingChecks: ["E2E"] }, now).message, /once the required checks pass. Waiting for: E2E\./);
  assert.equal(mergeGateView(gate({ mergeStatus: "MERGED" }), { ...ready, blockers: ["The pull request is already merged"] }, now).label, "Merged");
});

test("a failed merge says why and can be retried once nothing blocks it", () => {
  const failed = gate({ mergeStatus: "FAILED", mergeError: "GitHub refused to merge the pull request: Merge conflict" });
  assert.deepEqual(mergeGateView(failed, ready, now), { label: "Merge failed", tone: "failed", message: "GitHub refused to merge the pull request: Merge conflict.", action: "RETRY" });
  assert.equal(mergeGateView(failed, { ...ready, failingChecks: ["Quality"] }, now).action, null);
});
