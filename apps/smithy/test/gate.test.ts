import assert from "node:assert/strict";
import { test } from "node:test";
import { approveReviewedGate } from "../src/gate.js";

test("review runner signs off only the reviewed SHA after explicit approval", async () => {
  const calls: string[] = [];
  const api = { request: async (path: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${path}`); return path.endsWith("/gate") ? { gate: { headSha: "a" } } : { task: { status: "APPROVED" } }; } };
  assert.equal(await approveReviewedGate(api, "task", "a", "b", "APPROVED"), false);
  assert.equal(calls.length, 0);
  assert.equal(await approveReviewedGate(api, "task", "a", "a", "APPROVED"), true);
  assert.equal(calls.at(-1), "POST /api/tasks/task/gate/approve");
});

test("a successful provider exit is not review approval", async () => {
  const api = { request: async () => ({ task: { status: "FIX_NEEDED" } }) };
  assert.equal(await approveReviewedGate(api, "task", "a", "a", "APPROVED"), false);
});

test("a gate that moved during review requires a fresh review", async () => {
  const api = { request: async (path: string) => path.endsWith("/gate") ? { gate: { headSha: "new" } } : { task: { status: "APPROVED" } } };
  assert.equal(await approveReviewedGate(api, "task", "old", "old", "APPROVED"), false);
});
