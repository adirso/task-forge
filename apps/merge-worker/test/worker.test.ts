import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskGate } from "@taskforge/contracts";
import { WorkPaused, needsSync, ordered, syncTask } from "../src/worker.js";

const head = "a".repeat(40), url = "https://github.com/example/repo/pull/1";
function fixture(targetBase = "main") {
  let gate = { headSha: head, approvedHeadSha: head, mergedHeadSha: head, delivery: { pullRequestUrl: url, baseRef: "main", status: "WAITING" } } as TaskGate;
  let pr = { head: { sha: head }, base: { ref: "main" }, state: "open", merged: false, draft: false };
  let status = "PASS";
  let merged = 0, reads = 0;
  const results: any[] = [], calls: string[] = [];
  const github = {
    target: async () => ({ sha: "c".repeat(40), current: true, native: false, queued: false }),
    verifiedUpdate: async () => false,
    update: async (): Promise<void> => { throw new Error("unexpected update"); },
    enqueue: async (): Promise<void> => { throw new Error("unexpected enqueue"); },
    feedback: async () => [],
    pullRequest: async () => { reads++; return structuredClone(pr); },
    evidence: async (_url: string, current: typeof pr) => ({ strict: true, headSha: current.head.sha, pullRequestUrl: url, baseRef: current.base.ref, requiredChecks: ["CI"], checks: [{ name: "CI", headSha: current.head.sha, status: status as "PASS" | "FAIL" | "PENDING" }] }),
    merge: async (_url: string, sha: string) => { assert.equal(sha, head); merged++; },
  };
  const api = async (path: string, method = "GET", body?: any) => {
    if (path.endsWith("/lease")) return { acquired: true };
    calls.push(`${method} ${path}`);
    if (path.endsWith("/result")) results.push(body);
    if (method === "PUT" && body.queue) gate.delivery!.queue = body.queue;
    if (method === "PUT" && (body.headSha !== gate.headSha || body.baseRef !== gate.delivery!.baseRef)) gate = { ...gate, headSha: body.headSha, approvedHeadSha: null, mergedHeadSha: null };
    return { gate: { ...gate, targetBase } };
  };
  return { github, api, results, calls, pr, gate, setStatus: (value: string) => { status = value; }, merged: () => merged, reads: () => reads };
}

test("required checks are recorded automatically and expected SHA is merged only after execution validation", async () => {
  const f = fixture();
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.ok(f.calls.includes("PUT /api/tasks/task/gate"));
  assert.ok(f.calls.includes("POST /api/tasks/task/gate/execute"));
  assert.equal(f.reads(), 2); assert.equal(f.merged(), 1);
  assert.equal(f.results.at(-1).status, "MERGED");
});
for (const status of ["FAIL", "PENDING"]) test(`${status} CI waits without merging or confirming`, async () => {
  const f = fixture(); f.setStatus(status);
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.equal(f.merged(), 0); assert.equal(f.results.length, 0);
  assert.ok(!f.calls.some((c) => c.endsWith("/execute")));
});

test("stale head clears authorization", async () => {
  const f = fixture(); f.pr.head.sha = "b".repeat(40);
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.equal(f.merged(), 0); assert.equal(f.results.length, 0);
});

test("head or target changing after evidence is recorded is not merged", async () => {
  for (const field of ["head", "base"]) {
    const f = fixture();
    const original = f.github.pullRequest;
    f.github.pullRequest = async () => { if (f.reads() === 1) { if (field === "head") f.pr.head.sha = "b".repeat(40); else f.pr.base.ref = "release"; } return original(); };
    await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
    assert.equal(f.merged(), 0);
  }
});

test("GitHub errors are visible and require human retry; errors never mark merged", async () => {
  const f = fixture(); f.github.merge = async () => { throw new Error("sensitive upstream body"); };
  await assert.rejects(syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api), /synchronization failed/);
  assert.deepEqual(f.results.map((r) => [r.status, r.error]), [["FAILED", "GITHUB_ERROR"]]);
  f.gate.delivery!.status = "FAILED";
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.equal(f.results.length, 1);
  f.gate.delivery!.status = "WAITING";
  f.github.merge = async () => undefined;
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.equal(f.results.at(-1).status, "MERGED");
});

test("restart reconciles confirmed GitHub merge after a lost callback", async () => {
  const f = fixture(); f.pr.merged = true;
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.equal(f.merged(), 0); assert.equal(f.results.at(-1).status, "MERGED");
});

test("policy errors stop GitHub writes", async () => {
  const f = fixture();
  await assert.rejects(syncTask({ id: "task", pullRequestUrl: url }, f.github, async (path, method, body) => {
    if (path.endsWith("/execute")) throw new Error("policy changed");
    return f.api(path, method, body);
  }));
  assert.equal(f.merged(), 0);
});

test("cancelling during the final pull request read sends no merge request", async () => {
  const f = fixture(); const lookup = f.github.pullRequest;
  let cancelled = false;
  f.github.pullRequest = async () => { const pr = await lookup(); if (f.reads() === 2) cancelled = true; return pr; };
  // Like TaskForge: cancelling revokes the authorization, so execution and failure reports are refused.
  await assert.rejects(syncTask({ id: "task", pullRequestUrl: url }, f.github, async (path, method, body) => {
    if (cancelled && /\/(execute|result)$/.test(path)) { f.calls.push(`refused ${path}`); throw new Error("TaskForge request failed (400)"); }
    return f.api(path, method, body);
  }), /synchronization failed/);
  assert.equal(f.reads(), 2);
  assert.ok(f.calls.includes("refused /api/tasks/task/gate/execute"));
  assert.equal(f.merged(), 0); assert.equal(f.results.length, 0);
});

test("execution is validated after every GitHub read and immediately before the merge", async () => {
  const f = fixture(); const order: string[] = [];
  const { pullRequest, evidence, merge } = f.github;
  f.github.pullRequest = async () => { order.push("read"); return pullRequest(); };
  f.github.evidence = async (...args) => { order.push("evidence"); return evidence(...args); };
  f.github.merge = async (...args) => { order.push("merge"); return merge(...args); };
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, async (path, method, body) => {
    if (path.endsWith("/execute")) order.push("execute");
    return f.api(path, method, body);
  });
  assert.deepEqual(order, ["read", "evidence", "read", "execute", "merge"]);
});

test("a failed first pull request lookup is recorded once against the authorized commit and can be retried", async () => {
  const f = fixture(); const lookup = f.github.pullRequest;
  f.github.pullRequest = async () => { throw new Error("401 sensitive upstream body"); };
  await assert.rejects(syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api), /synchronization failed/);
  assert.deepEqual(f.results, [{ headSha: head, pullRequestUrl: url, baseRef: "main", status: "FAILED", error: "GITHUB_ERROR" }]);
  f.gate.delivery!.status = "FAILED";
  await assert.rejects(syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api));
  assert.equal(f.results.length, 1);
  // Access is restored, but only a person's retry may resume the merge.
  f.github.pullRequest = lookup;
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.equal(f.merged(), 0);
  f.gate.delivery!.status = "WAITING";
  await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.equal(f.merged(), 1); assert.equal(f.results.at(-1).status, "MERGED");
});

test("a failed lookup without a current authorization records nothing", async () => {
  for (const change of [
    (gate: TaskGate) => { gate.mergedHeadSha = null; },
    (gate: TaskGate) => { gate.mergedHeadSha = "b".repeat(40); },
    (gate: TaskGate) => { gate.delivery!.pullRequestUrl = "https://github.com/example/repo/pull/2"; },
    (gate: TaskGate) => { gate.delivery!.status = "MERGED"; },
    (gate: TaskGate) => { gate.delivery = null; },
  ]) {
    const f = fixture(); change(f.gate);
    f.github.pullRequest = async () => { throw new Error("503"); };
    await assert.rejects(syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api), /synchronization failed/);
    assert.equal(f.results.length, 0);
  }
});

test("the sweep skips cancelled tasks and finished pull requests", () => {
  const open = { pullRequestUrl: url, pullRequestState: "OPEN", status: "IN_REVIEW" };
  assert.equal(needsSync(open), true);
  assert.equal(needsSync({ ...open, pullRequestState: null }), true);
  assert.equal(needsSync({ ...open, status: "CANCELLED" }), false);
  assert.equal(needsSync({ ...open, pullRequestState: "MERGED" }), false);
  assert.equal(needsSync({ ...open, pullRequestState: "CLOSED" }), false);
  assert.equal(needsSync({ ...open, pullRequestUrl: null }), false);
});

test("a merge conflict is reported and not merged", async () => {
  const f = fixture();
  const evidence = f.github.evidence;
  await syncTask({ id: "task", pullRequestUrl: url }, { ...f.github, evidence: async (...args) => ({ ...(await evidence(...args)), mergeConflict: true }) }, f.api);
  assert.ok(f.calls.includes("PUT /api/tasks/task/gate"));
  assert.equal(f.merged(), 0); assert.equal(f.results.length, 0);
});

for (const expected of ["main", "phase/tas-23"]) {
  for (const actual of ["main", "phase/tas-23"]) test(`target ${expected} with PR based on ${actual}`, async () => {
    const f = fixture(expected);
    f.pr.base.ref = actual;
    f.gate.delivery!.baseRef = actual;
    await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
    assert.equal(f.merged(), Number(expected === actual));
    assert.equal(f.calls.some((call) => call.endsWith("/execute")), expected === actual);
  });
}

test("dependencies, priority and age determine order across pages", () => {
  const tasks = [["blocked","URGENT","1"],["late","HIGH","3"],["early","HIGH","2"],["low","LOW","1"]]
    .map(([id, priority, createdAt]) => ({ id, priority, createdAt, dependencies: id === "blocked" ? [{ isBlocking: true }] : [] }));
  assert.deepEqual(ordered(tasks as Parameters<typeof ordered>[0]).map(t => t.id), ["early","late","low","blocked"]);
});

test("a second green PR needs a new head and fresh checks after the first lands", async () => {
  const sweep = new Map(), first = fixture(), second = fixture();
  const task = { id: "second", pullRequestUrl: url };
  await syncTask({ ...task, id: "first" }, first.github, first.api, sweep);
  let updates = 0;
  second.github.target = async () => ({ sha: "d".repeat(40), current: first.merged() === 0, native: false, queued: false });
  second.github.update = async () => { updates++; };
  await syncTask(task, second.github, second.api, sweep);
  assert.equal(updates, 1);
  second.pr.head.sha = "e".repeat(40);
  second.gate.headSha = second.gate.mergedHeadSha = second.pr.head.sha;
  second.setStatus("FAIL");
  await syncTask(task, second.github, second.api, new Map());
  assert.equal(first.merged(), 1);
  assert.equal(second.merged(), 0);
});

test("update failure reports repair and permits the next item", async () => {
  const sweep = new Map(), failed = fixture(), next = fixture();
  failed.github.target = async () => ({ sha: "d".repeat(40), current: false, native: false, queued: false });
  failed.github.update = async () => {
    Object.assign(failed.pr, { mergeable_state: "dirty" });
    throw new Error("Conflict");
  };
  let repair = false;
  await assert.rejects(syncTask({ id: "one", pullRequestUrl: url }, failed.github, async (path, method, body: any) => {
    if (body?.mergeConflict) repair = true;
    return failed.api(path, method, body);
  }, sweep));
  assert.ok(repair);
  await syncTask({ id: "two", pullRequestUrl: url }, next.github, next.api, sweep);
  assert.equal(next.merged(), 1);
});

test("native queue submission survives restart without double enqueue or early confirmation", async () => {
  const f = fixture();
  let entries = 0;
  f.github.target = async () => ({ sha: head, current: false, native: true, queued: entries > 0 });
  f.github.enqueue = async () => { entries++; };
  for (let i = 0; i < 2; i++) await syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api);
  assert.equal(entries, 1);
  assert.equal(f.merged(), 0);
  assert.equal(f.results.length, 0);
});

test("loose protection or a target change during validation prevents a direct merge", async () => {
  const f = fixture();
  const evidence = f.github.evidence;
  f.github.evidence = async (...args) => ({ ...await evidence(...args), strict: false });
  await assert.rejects(syncTask({ id: "task", pullRequestUrl: url }, f.github, f.api));
  assert.equal(f.merged(), 0);
  const race = fixture();
  let reads = 0;
  race.github.target = async () => ({ sha: String(++reads).repeat(40), current: true, native: false, queued: false });
  await syncTask({ id: "task", pullRequestUrl: url }, race.github, race.api);
  assert.equal(race.merged(), 0);
});

test("a forbidden branch update fails without reporting a conflict", async () => {
  const f = fixture();
  f.github.target = async () => ({ sha: head, current: false, native: false, queued: false });
  f.github.update = async () => { throw new Error("403"); };
  const conflicts: boolean[] = [];
  await assert.rejects(syncTask({ id: "task", pullRequestUrl: url }, f.github, async (path, method, body: any) => {
    if (body?.mergeConflict) conflicts.push(true);
    return f.api(path, method, body);
  }));
  assert.deepEqual(conflicts, []);
  assert.equal(f.results.at(-1).status, "FAILED");
});

for (const reason of ["ejected", "timeout"]) test(`${reason} survives restart and frees the lane`, async () => {
  const f = fixture(), next = fixture(), sweep = new Map();
  const task = { id: "first", pullRequestUrl: url };
  let submissions = 0;
  f.github.target = async () => ({ sha: head, current: false, native: true, queued: false });
  f.github.enqueue = async () => { submissions++; };
  if (reason === "timeout") f.setStatus("PENDING");
  await syncTask(task, f.github, f.api);
  if (reason === "timeout") {
    assert.ok(f.gate.delivery?.queue?.checksSince);
    f.gate.delivery.queue.checksSince = 0;
  }
  await assert.rejects(syncTask(task, f.github, f.api, sweep));
  assert.equal(submissions, reason === "timeout" ? 0 : 1);
  assert.equal(f.results.at(-1).status, "FAILED");
  await syncTask({ ...task, id: "second" }, next.github, next.api, sweep);
  assert.equal(next.merged(), 1);
});

for (const timeout of [true, false]) test(timeout ? "accepted update survives timeout" : "failed read after update still permits verification", async () => {
  const f = fixture(), task = { id: "task", pullRequestUrl: url };
  const target = "b".repeat(40);
  f.github.target = async () => ({ sha: target, current: false, native: false, queued: false });
  f.github.update = async () => {
    f.pr.head.sha = "c".repeat(40);
    if (timeout) throw new Error("timeout");
  };
  await syncTask(task, f.github, f.api);
  assert.deepEqual(f.results, []);
  if (!timeout) {
    await assert.rejects(syncTask(task, { ...f.github, pullRequest: async () => { throw new Error("offline"); } }, f.api));
    assert.equal(f.results[0].status, "FAILED");
    f.gate.delivery!.status = "FAILED";
  }
  f.github.verifiedUpdate = async () => true;
  let proof;
  await syncTask(task, f.github, async (path, method, body: any) => {
    if (body?.verifiedUpdate) proof = body.verifiedUpdate;
    return f.api(path, method, body);
  });
  assert.deepEqual(proof, { previous: head, target });
});

test("the worker reports changes with gate evidence and does not merge on an old authorization", async () => {
  const f = fixture();
  const feedback = [{ sourceId: "review", body: "fix", filePath: null, lineNumber: null }];
  let reported;
  await syncTask({ id: "task", pullRequestUrl: url }, { ...f.github, feedback: async () => feedback }, async (path, method, body) => {
    if (method === "PUT") reported = body;
    return f.api(path, method, body);
  });
  assert.deepEqual(reported, { ...await f.github.evidence(url, f.pr), feedback });
  assert.equal(f.merged(), 0);
});

test("a fresh authorization executes after TaskForge accepts a still-visible summary", async () => {
  const f = fixture();
  const feedback = async () => [{ sourceId: "summary", body: "fix", filePath: null, lineNumber: null }];
  await syncTask({ id: "task", pullRequestUrl: url }, { ...f.github, feedback }, async (path, method, body) => {
    const result = await f.api(path, method, body);
    return { ...result, gate: { ...result.gate, feedbackHandled: method === "PUT" } };
  });
  assert.ok(f.calls.includes("POST /api/tasks/task/gate/execute"));
  assert.equal(f.merged(), 1);
  assert.equal(f.results.at(-1).status, "MERGED");
});

test("one report carries both the verified diff and review feedback", async () => {
  const f = fixture();
  const diff = { paths: ["auth/a.ts"], files: 1, lines: 2 };
  const feedback = [{ sourceId: "review", body: "fix", filePath: null, lineNumber: null }];
  let reported;
  await syncTask({ id: "task", pullRequestUrl: url }, { ...f.github, diff: async () => diff, feedback: async () => feedback }, async (path, method, body) => {
    if (method === "PUT") reported = body;
    return { requiresDiff: true, ...await f.api(path, method, body) };
  });
  assert.deepEqual(reported, { ...await f.github.evidence(url, f.pr), feedback, diff });
  assert.equal(f.merged(), 0);
});

test("queue reports keep the verified diff, and a moved target waits for the next sweep", async () => {
  const f = fixture(), moved = fixture();
  const diff = { paths: ["auth/a.ts"], files: 1, lines: 2 };
  const reports: any[] = [];
  const record = (api: typeof f.api) => async (path: string, method?: string, body?: any) => {
    if (method === "PUT") reports.push(body);
    return { requiresDiff: true, ...await api(path, method, body) };
  };
  await syncTask({ id: "task", pullRequestUrl: url }, { ...f.github, diff: async () => diff }, record(f.api));
  assert.equal(f.merged(), 1);
  assert.ok(reports.some(body => body.queue));
  let base = 0;
  const pullRequest = async () => ({ ...await moved.github.pullRequest(), base: { ref: "main", sha: String(++base) } });
  await syncTask({ id: "task", pullRequestUrl: url }, { ...moved.github, pullRequest, diff: async () => diff }, record(moved.api));
  assert.equal(moved.merged(), 0);
  assert.deepEqual(moved.results, []);
  for (const body of reports) assert.deepEqual(body.diff, diff);
});

test("a pause during execution leaves the authorized merge waiting for a later sweep", async () => {
  const f = fixture();
  const task = { id: "task", pullRequestUrl: url };
  await syncTask(task, f.github, async () => ({ workPaused: true }));
  assert.equal(f.reads(), 0);
  await syncTask(task, f.github, async (path, method, body) => {
    if (path.endsWith("/execute")) throw new WorkPaused();
    return f.api(path, method, body);
  });
  assert.equal(f.results.length, 0);
  assert.equal(f.merged(), 0);
  await syncTask(task, f.github, f.api);
  assert.equal(f.merged(), 1);
});
