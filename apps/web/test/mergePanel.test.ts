import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskGate } from "@taskforge/contracts";
import { mergeStatus } from "../src/lib/mergeStatus";

test("the panel shows live queue details only for the authorized unfinished PR", () => {
  const gate = { headSha: "head", mergedHeadSha: "head", delivery: {
    status: "WAITING", queue: { position: 2, reason: "dependencies" }
  } } as TaskGate;
  assert.equal(mergeStatus(gate, false, false, true), "Merge queue #2. Waiting for dependencies.");
  assert.doesNotMatch(mergeStatus(gate, false, false, false), /queue/);
  assert.doesNotMatch(mergeStatus(gate, true, false, true), /queue/);
  gate.delivery!.status = "FAILED";
  assert.match(mergeStatus(gate, false, false, true), /Retry/);
});
