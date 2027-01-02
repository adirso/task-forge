import assert from "node:assert/strict";
import test from "node:test";
import type { ManagementSnapshot, ManagementTask } from "@taskforge/contracts";
import { decide } from "../src/decide.js";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MINUTE = 60_000;
const implement = { role: "IMPLEMENTER", kind: "IMPLEMENTATION", agentId: "impl" } as const;
const review = { role: "REVIEWER", kind: "REVIEW", agentId: "rev" } as const;

let number = 0;
function task(input: Partial<ManagementTask> = {}): ManagementTask {
  number += 1;
  return { id: `task-${number}`, number, title: "Task", status: "BACKLOG", priority: "MEDIUM", position: number, assigneeId: null, assigneeKind: null, active: false, blockedBy: [], runCount: 0, runLimit: 6, next: implement, dispatch: null, hold: null, latestRun: null, ...input };
}
/** A task its agent is working on. */
const working = (input: Partial<ManagementTask> = {}) => task({ status: "IN_PROGRESS", assigneeId: "impl", assigneeKind: "AGENT", active: true, next: null, runCount: 1, ...input });
function run(input: Partial<NonNullable<ManagementTask["latestRun"]>> = {}): NonNullable<ManagementTask["latestRun"]> {
  return { id: "run", kind: "IMPLEMENTATION", status: "SUCCEEDED", controlState: "ACTIVE", agentId: "impl", attemptCount: 1, maxAttempts: 3, createdAt: ago(60 * MINUTE), updatedAt: ago(MINUTE), completedAt: ago(MINUTE), ...input };
}
function snapshot(tasks: ManagementTask[], input: Partial<ManagementSnapshot> = {}): ManagementSnapshot {
  return {
    serverTime: new Date(NOW).toISOString(), project: { id: "p", key: "P", name: "Project" },
    policy: { managerAgentId: "boss", implementerAgentId: "impl", reviewerAgentId: "rev", maxActiveTasks: 1 },
    workflow: { implementationQueue: "TODO", implementationStart: "IN_PROGRESS", reviewHandoff: "READY_FOR_REVIEW", reviewStart: "IN_REVIEW", fixNeeded: "FIX_NEEDED", fixStart: "IN_PROGRESS", reReview: "RE_REVIEW", approved: "APPROVED" } as ManagementSnapshot["workflow"],
    activePhase: { id: "phase", number: 1 },
    agents: [{ id: "impl", name: "Builder", unavailableReason: null, busyTasks: 0, maxConcurrency: null }, { id: "rev", name: "Reviewer", unavailableReason: null, busyTasks: 0, maxConcurrency: null }],
    tasks, ...input,
  };
}
const away = (id: string) => snapshot([]).agents.map((agent) => agent.id === id ? { ...agent, unavailableReason: "it is offline" } : agent);
const actions = (...args: Parameters<typeof decide>) => decide(...args).map(({ task: item, action }) => [item.number, action.action]);
const reason = (item: ManagementTask) => { const [decision, ...rest] = decide(snapshot([item])); assert.equal(rest.length, 0); assert.equal(decision?.action.action, "HOLD"); return decision!.action.action === "HOLD" ? decision!.action.reason : ""; };

test("new work starts in order, up to the active-task limit", () => {
  const blocked = task({ blockedBy: ["P-9"] });
  const [first, second, moved] = [task(), task(), task({ status: "TODO" })];
  assert.deepEqual(actions(snapshot([blocked, first, second, moved])), [[moved.number, "DISPATCH"]], "a task moved to the queue by hand goes first");
  const policy = { ...snapshot([]).policy, maxActiveTasks: 2 };
  assert.deepEqual(actions(snapshot([blocked, first, second], { policy })), [[first.number, "DISPATCH"], [second.number, "DISPATCH"]]);
  assert.deepEqual(actions(snapshot([working({ latestRun: run({ status: "RUNNING" }) }), first])), []);
  assert.deepEqual(actions(snapshot([first], { activePhase: null })), []);
  assert.deepEqual(decide(snapshot([first]))[0]!.action, { action: "DISPATCH", expectedStatus: "BACKLOG", expectedAssigneeId: null });
});

test("later steps are handed over once the previous run has settled, whatever the active-task limit", () => {
  const ready = (completedAt: string) => working({ status: "READY_FOR_REVIEW", next: review, latestRun: run({ completedAt }) });
  assert.deepEqual(actions(snapshot([ready(ago(4_000))])), []);
  const settled = ready(ago(5_000));
  assert.deepEqual(actions(snapshot([working({ latestRun: run({ status: "RUNNING" }) }), settled])), [[settled.number, "DISPATCH"]]);
  const agents = snapshot([]).agents.map((agent) => ({ ...agent, busyTasks: 1, maxConcurrency: 1 }));
  assert.deepEqual(actions(snapshot([settled], { agents })), [], "a busy reviewer gets it later");
});

test("tasks people control are left alone", () => {
  const paused = { status: "RUNNING", controlState: "PAUSED" } as const;
  assert.deepEqual(actions(snapshot([
    working({ assigneeId: "person", assigneeKind: "HUMAN", latestRun: run({ status: "FAILED", attemptCount: 3 }) }),
    working({ latestRun: run(paused) }),
    working({ latestRun: run({ status: "PENDING", controlState: "WAITING_FOR_INPUT", updatedAt: ago(60 * MINUTE) }) }),
    working({ latestRun: null }),
    working({ latestRun: run({ status: "FAILED", attemptCount: 3 }), hold: { id: "h", kind: "STUCK", reason: "", heldAt: ago(0), stoppedAt: null, request: null } }),
  ])), []);
});

test("a failed run is retried after one minute, then after five, then held", () => {
  const failed = (attemptCount: number, minutes: number) => working({ latestRun: run({ status: "FAILED", attemptCount, completedAt: ago(minutes * MINUTE) }) });
  assert.deepEqual(actions(snapshot([failed(1, 0.9)])), []);
  assert.equal(decide(snapshot([failed(1, 1)]))[0]?.action.action, "RETRY");
  assert.deepEqual(actions(snapshot([failed(2, 4.9)])), []);
  assert.equal(decide(snapshot([failed(2, 5)]))[0]?.action.action, "RETRY");
  assert.match(reason(failed(3, 0)), /failed 3 times and has no attempts left/);
});

test("work that never starts or never moves is held", () => {
  const dispatched = (minutes: number, latestRun: ManagementTask["latestRun"] = null) => working({ status: "TODO", dispatch: { ...implement, dispatchedAt: ago(minutes * MINUTE) }, latestRun });
  assert.deepEqual(actions(snapshot([dispatched(9)])), []);
  assert.match(reason(dispatched(10)), /Builder did not start within 10 minutes/);
  assert.match(reason(working({ latestRun: run({ status: "PENDING", completedAt: null, updatedAt: ago(10 * MINUTE) }) })), /did not start/, "a retry nobody claims");
  assert.deepEqual(actions(snapshot([working({ latestRun: run({ status: "PENDING", completedAt: null, updatedAt: ago(10 * MINUTE), retryAt: ago(-30 * MINUTE) }) })])), [], "a run that waits for a provider limit");
  // The hand-over happened after the earlier run ended.
  assert.deepEqual(actions(snapshot([dispatched(6, run({ completedAt: ago(7 * MINUTE), updatedAt: ago(7 * MINUTE) }))])), []);

  const ended = (status: "SUCCEEDED" | "CANCELLED", minutes: number) => working({ latestRun: run({ status, completedAt: ago(minutes * MINUTE) }) });
  assert.deepEqual(actions(snapshot([ended("SUCCEEDED", 4.9)])), []);
  assert.match(reason(ended("SUCCEEDED", 5)), /status did not change/);
  assert.match(reason(ended("CANCELLED", 5)), /was cancelled/);
  // A fix that is just starting still shows the review before it.
  assert.deepEqual(actions(snapshot([working({ latestRun: run({ kind: "RE_REVIEW", agentId: "rev", completedAt: ago(20 * MINUTE) }) })])), []);
});

test("the owner is asked for more runs only when a step needs one", () => {
  const full = { runCount: 6, latestRun: run({ kind: "FIX" }) };
  const item = working({ ...full, status: "RE_REVIEW", next: { ...review, kind: "RE_REVIEW" } });
  assert.deepEqual(actions(snapshot([item])), [[item.number, "REQUEST_RUNS"]]);
  assert.deepEqual(actions(snapshot([working({ ...full, latestRun: run({ status: "RUNNING" }) })])), []);
  const unclaimed = working({ runCount: 6, next: implement, latestRun: run({ status: "PENDING", updatedAt: ago(30 * MINUTE), completedAt: null }) });
  assert.deepEqual(actions(snapshot([unclaimed])), [[unclaimed.number, "DISPATCH"]], "a run nobody claimed is offered again");
});

test("an unavailable agent causes one alert after 15 minutes, and work continues when it returns", () => {
  const [first, second] = [task(), task()];
  const at = (minutes: number) => new Map([["impl", NOW - minutes * MINUTE]]);
  const policy = { ...snapshot([]).policy, maxActiveTasks: 5 };
  const offline = (tasks: ManagementTask[]) => snapshot(tasks, { agents: away("impl"), policy });
  assert.deepEqual(actions(offline([first, second]), at(14)), []);
  const [alert, ...rest] = decide(offline([first, second]), at(15));
  assert.equal(rest.length, 0);
  assert.deepEqual(alert!.action, { action: "HOLD", expectedStatus: "BACKLOG", expectedAssigneeId: null, reason: "Builder has been unavailable for 15 minutes because it is offline. Work continues by itself when it is available again.", waitForAgent: true });
  const alerted = { ...first, hold: { id: "h", kind: "AGENT_WAIT", reason: "", heldAt: ago(0), stoppedAt: null, request: null } as const };
  assert.deepEqual(actions(offline([alerted, second]), at(60)), []);
  assert.deepEqual(actions(snapshot([alerted])), [[first.number, "DISPATCH"]]);
  // A failed run waits for its agent too, without using an attempt.
  const failed = working({ latestRun: run({ status: "FAILED", completedAt: ago(20 * MINUTE) }) });
  assert.deepEqual(actions(offline([failed]), at(1)), []);
  assert.deepEqual(actions(offline([failed]), at(15)), [[failed.number, "HOLD"]]);
});

test("file conflicts defer once, including overlaps within a dispatch batch", () => {
  const first = task({ fileConflict: true });
  const second = task({ expectedFiles: ["src/**"] });
  const third = task({ expectedFiles: ["src/main.ts"] });
  const fourth = task({ expectedFiles: ["README.md"] });
  const state = snapshot([first, second, third, fourth]);
  assert.deepEqual(actions(state), [[first.number, "DISPATCH"]]);
  state.policy = { ...state.policy, preferDisjointFiles: true, maxActiveTasks: 2 };
  assert.deepEqual(actions(state), [[second.number, "DISPATCH"], [fourth.number, "DISPATCH"]]);
  assert.deepEqual(actions({ ...state, tasks: [first] }), [[first.number, "DISPATCH"]]);
});
