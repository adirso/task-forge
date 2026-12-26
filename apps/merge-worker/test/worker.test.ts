import assert from "node:assert/strict";
import test from "node:test";
import type { MergeStatus } from "@taskforge/contracts";
import { GithubError, type CheckResult, type PullRequest } from "../src/github.js";
import { ApiError, type Evidence, type MergeOutcome } from "../src/taskforge.js";
import { MergeWorker, gateChecks } from "../src/worker.js";

const head = "a".repeat(40);
const next = "b".repeat(40);
const url = "https://github.com/acme/app/pull/7";
const open: PullRequest = { state: "open", merged: false, draft: false, headSha: head, baseRef: "main", mergeCommitSha: null };
const merged: PullRequest = { ...open, state: "closed", merged: true, mergeCommitSha: "c".repeat(40) };
const pass = (name: string): CheckResult => ({ name, status: "PASS", detailsUrl: null });
const confirmation: MergeOutcome = { outcome: "MERGED", headSha: head, pullRequestUrl: url, mergeCommitSha: merged.mergeCommitSha };

/** One task and its pull request. `reads` are GitHub's answers in order; the last one repeats. */
function setup(options: { reads?: Array<PullRequest | Error>; required?: string[]; extra?: string[]; results?: CheckResult[]; status?: MergeStatus | null; authorizedHead?: string; mergeError?: Error; startError?: Error; tasks?: string[] } = {}) {
  const reads = [...(options.reads ?? [open, open, merged])];
  const calls = { evidence: [] as Evidence[], starts: [] as string[], merges: [] as Array<[string, string]>, results: [] as MergeOutcome[], requiredReads: 0 };
  const lines: string[] = [];
  const worker = new MergeWorker({
    queue: async () => (options.tasks ?? ["TAS-1"]).map((taskKey) => ({ taskId: taskKey, taskKey, pullRequestUrl: url })),
    record: async (_id, evidence) => { calls.evidence.push(evidence); return { mergedHeadSha: options.authorizedHead ?? head, mergeStatus: options.status === undefined ? "AUTHORIZED" : options.status }; },
    start: async (_id, headSha) => { if (options.startError) throw options.startError; calls.starts.push(headSha); },
    finish: async (_id, result) => { calls.results.push(result); },
  }, {
    pullRequest: async () => { const read = reads.length > 1 ? reads.shift()! : reads[0]!; if (read instanceof Error) throw read; return read; },
    requiredChecks: async () => { calls.requiredReads += 1; return options.required ?? ["Quality"]; },
    checkResults: async () => options.results ?? [pass("Quality")],
    merge: async (_ref, headSha, method) => { calls.merges.push([headSha, method]); if (options.mergeError) throw options.mergeError; },
  }, { requiredChecks: options.extra ?? [], method: "squash" }, (line) => lines.push(line));
  return { worker, calls, lines };
}

test("an authorized commit with passing checks is merged and confirmed", async () => {
  const { worker, calls } = setup();
  assert.equal(await worker.runCycle(), true);
  assert.deepEqual(calls.evidence, [{ headSha: head, pullRequestUrl: url, baseRef: "main", requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: head, detailsUrl: null }] }]);
  assert.deepEqual(calls.merges, [[head, "squash"]]);
  assert.deepEqual(calls.results, [confirmation]);
});

test("nothing is merged without an authorization of the current head", async () => {
  for (const options of [{ status: null }, { status: "FAILED" as const }, { status: "MERGED" as const }, { authorizedHead: next }]) {
    const { worker, calls } = setup(options);
    assert.equal(await worker.runCycle(), true);
    assert.equal(calls.evidence.length, 1, "CI results are reported either way");
    assert.deepEqual([calls.starts, calls.merges, calls.results], [[], [], []]);
  }
});

test("failing, running and missing required checks hold the merge", async () => {
  for (const [results, expected] of [[[{ ...pass("Quality"), status: "FAIL" as const }], "FAIL"], [[{ ...pass("Quality"), status: "PENDING" as const }], "PENDING"], [[pass("Other")], "PENDING"]] as const) {
    const { worker, calls } = setup({ results: [...results] });
    assert.equal(await worker.runCycle(), true);
    assert.equal(calls.evidence[0]!.checks[0]!.status, expected);
    assert.deepEqual([calls.starts, calls.merges], [[], []]);
  }
});

test("checks nobody requires do not hold the merge, and configured ones do", async () => {
  const results = [pass("Quality"), { ...pass("Lint"), status: "FAIL" as const }];
  const optional = setup({ results });
  await optional.worker.runCycle();
  assert.equal(optional.calls.merges.length, 1);
  const configured = setup({ results, extra: ["Lint"] });
  await configured.worker.runCycle();
  assert.deepEqual(configured.calls.evidence[0]!.requiredChecks, ["Lint", "Quality"]);
  assert.deepEqual(configured.calls.merges, []);
});

test("a branch without required checks is never merged into, and that is said once", async () => {
  const { worker, calls, lines } = setup({ required: [] });
  assert.equal(await worker.runCycle(), false);
  await worker.runCycle();
  assert.deepEqual([calls.evidence, calls.merges], [[], []]);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /No check is required for main/);
});

test("a pull request that changed after the evidence was read is not merged", async () => {
  for (const [change, reason] of [[{ headSha: next }, "STALE_HEAD"], [{ baseRef: "production" }, "NOT_MERGEABLE"], [{ state: "closed" as const }, "CLOSED"], [{ draft: true }, "DRAFT"]] as const) {
    const { worker, calls } = setup({ reads: [open, { ...open, ...change }] });
    await worker.runCycle();
    assert.deepEqual(calls.merges, []);
    const [result] = calls.results;
    assert.ok(result?.outcome === "FAILED");
    assert.deepEqual([result.reason, result.headSha], [reason, head]);
  }
});

test("GitHub's refusals are reported and never as merged", async () => {
  for (const reason of ["STALE_HEAD", "NOT_MERGEABLE", "PERMISSION", "AUTHENTICATION", "NOT_FOUND"] as const) {
    const { worker, calls } = setup({ reads: [open], mergeError: new GithubError(reason, "GitHub said no") });
    assert.equal(await worker.runCycle(), true);
    assert.deepEqual(calls.results, [{ outcome: "FAILED", headSha: head, reason, detail: "GitHub said no" }]);
  }
});

test("after a lost answer the pull request decides whether the merge happened", async () => {
  const mergeError = new GithubError("TIMEOUT", "GitHub did not answer in time");
  const done = setup({ mergeError });
  await done.worker.runCycle();
  assert.deepEqual(done.calls.results, [confirmation]);

  const notDone = setup({ reads: [open], mergeError });
  await notDone.worker.runCycle();
  assert.deepEqual(notDone.calls.results, [{ outcome: "FAILED", headSha: head, reason: "TIMEOUT", detail: "GitHub did not answer in time" }]);

  const unknown = setup({ reads: [open, open, new GithubError("NETWORK", "GitHub could not be reached"), merged], mergeError });
  assert.equal(await unknown.worker.runCycle(), false);
  assert.deepEqual(unknown.calls.results, [], "no claim either way");
  await unknown.worker.runCycle();
  assert.deepEqual(unknown.calls.results, [confirmation]);
  assert.equal(unknown.calls.merges.length, 1);
});

test("an accepted merge is confirmed only once GitHub shows it", async () => {
  const { worker, calls } = setup({ reads: [open, open, open, merged] });
  await worker.runCycle();
  assert.deepEqual(calls.results, []);
  await worker.runCycle();
  assert.deepEqual(calls.results, [confirmation]);
  assert.equal(calls.merges.length, 1);
});

test("a merge someone made on GitHub is confirmed without merging", async () => {
  const { worker, calls } = setup({ reads: [merged] });
  await worker.runCycle();
  assert.deepEqual([calls.evidence, calls.merges, calls.results], [[], [], [confirmation]]);
});

test("nothing is merged when TaskForge refuses the start", async () => {
  const refused = new ApiError(409, "This merge is already under way or finished");
  const busy = setup({ status: "MERGING", startError: refused });
  assert.equal(await busy.worker.runCycle(), true, "waiting for an open attempt is normal");
  const blocked = setup({ startError: refused });
  assert.equal(await blocked.worker.runCycle(), false);
  assert.deepEqual([busy.calls.merges, blocked.calls.merges], [[], []]);
});

test("one failing pull request does not stop the others, but a rate limit ends the cycle", async () => {
  const broken = setup({ tasks: ["TAS-1", "TAS-2"], reads: [new GithubError("NOT_FOUND", "token=abc missing"), open, open, merged] });
  assert.equal(await broken.worker.runCycle(), false);
  assert.deepEqual(broken.calls.results, [confirmation]);
  assert.equal(broken.lines[0], "TAS-1: token=[REDACTED] missing");
  const limited = setup({ tasks: ["TAS-1", "TAS-2"], reads: [new GithubError("RATE_LIMIT", "slow down"), open, open, merged] });
  assert.equal(await limited.worker.runCycle(), false);
  assert.deepEqual(limited.calls.evidence, []);
});

test("required checks are not read again on every cycle", async () => {
  const { worker, calls } = setup({ reads: [open], status: null });
  for (let cycle = 0; cycle < 3; cycle += 1) await worker.runCycle();
  assert.equal(calls.requiredReads, 1);
});

test("duplicate names keep the worst result, and required checks survive the limit", () => {
  const results: CheckResult[] = [pass("Build"), { ...pass("Build"), status: "FAIL" }, pass("Build"), ...Array.from({ length: 300 }, (_, index) => pass(`check ${index}`)), pass("x".repeat(161))];
  const checks = gateChecks(["Missing", "Build"], results, head);
  assert.equal(checks.length, 200);
  assert.deepEqual(checks.slice(0, 2).map(({ name, status }) => [name, status]), [["Missing", "PENDING"], ["Build", "FAIL"]]);
  assert.ok(checks.every(({ name }) => name.length <= 160));
});
