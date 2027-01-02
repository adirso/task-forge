import assert from "node:assert/strict";
import { test } from "node:test";
import { TaskGateApplicationService } from "../src/application/gate-service.js";
import type { RepositorySet } from "../src/application/repositories.js";

const task = { id: "task-1", projectId: "project-1", creatorId: "owner-1", status: "IN_REVIEW", pullRequestState: "OPEN" } as never;
const project = { id: "project-1", ownerId: "owner-1", availableStatuses: ["IN_REVIEW", "READY_FOR_REVIEW"], reviewPolicy: { requireIndependentReview: false, requiredReviewerCount: 1, allowedReviewerAgentIds: [] as string[] } };
function setup(reviewPolicy = project.reviewPolicy) {
  const taskRecord: any = { ...task, pullRequestUrl: "https://github.com/example/repo/pull/1" };
  let gate: any = null; const findings: any[] = []; const artifacts: any[] = [];
  const implementationRun = { id: "run-1", executedById: "implementer-1" };
  const updates: any[] = [];
  const set = { updates: { create: async (update: unknown) => updates.push(update), listForTask: async () => ({ items: updates }) }, projects: { findById: async () => ({ ...project, reviewPolicy }) }, memberships: { isMember: async () => true }, users: { findById: async (id: string) => ({ id, kind: id === "owner-1" ? "HUMAN" : "AGENT", role: id === "owner-1" ? "ADMIN" : "MEMBER" }) }, tasks: { findById: async () => taskRecord, update: async (_id: string, input: unknown) => Object.assign(taskRecord, input) }, handoffs: { findPublishedByTaskHead: async () => ({ runId: "run-1" }) }, runs: { listForTask: async () => [], findById: async () => implementationRun }, findings: { listForTask: async () => findings }, plans: { lockTask: async () => undefined }, artifacts: { listForTask: async (_taskId: string, headSha?: string) => artifacts.filter((artifact) => !headSha || artifact.headSha === headSha) }, activity: { record: async () => undefined }, gates: {
    findByTask: async () => gate,
    invalidateApprovals: async () => { if (gate) gate.approvals = []; },
    save: async (input: any) => { gate = input; return input; },
    approve: async (_id: string, headSha: string, actorId: string, approvalPolicy: { requiredReviewerCount: number; excludedReviewerId: string | null; allowedReviewerIds: string[]; provider?: string | null }, now: string) => { if (!gate || gate.headSha !== headSha) return null; const approvals = gate.approvals.some((item: any) => item.reviewerId === actorId) ? gate.approvals : [...gate.approvals, { reviewerId: actorId, approvedAt: now, provider: approvalPolicy.provider }]; const eligible = approvals.filter((item: any) => (!approvalPolicy.excludedReviewerId || item.reviewerId !== approvalPolicy.excludedReviewerId) && (!approvalPolicy.allowedReviewerIds.length || approvalPolicy.allowedReviewerIds.includes(item.reviewerId))); gate = { ...gate, approvals, approvedHeadSha: eligible.length >= approvalPolicy.requiredReviewerCount ? headSha : null, approvedById: eligible.length >= approvalPolicy.requiredReviewerCount ? actorId : null, approvedAt: eligible.length >= approvalPolicy.requiredReviewerCount ? now : null }; return gate; },
    merge: async (_id: string, headSha: string, actorId: string, now: string) => { if (!gate || gate.headSha !== headSha || gate.approvedHeadSha !== headSha) return null; gate = { ...gate, mergedHeadSha: headSha, mergedById: actorId, mergedAt: now }; return gate; },
  } } as unknown as RepositorySet;
  return { updates, set, findings, artifacts, taskRecord, service: new TaskGateApplicationService({ run: async (work) => work(set) }, () => "2026-08-24T12:00:00.000Z") };
}

const human = { actor: { userId: "owner-1", kind: "HUMAN" as const, role: "ADMIN" as const, name: "Owner", tokenScopes: null } };
const codex = { actor: { userId: "codex-1", kind: "AGENT" as const, role: "MEMBER" as const, name: "Review Agent", tokenScopes: ["task:gate:approve"] as const } };

test("approval and merge require accepted criteria for the gate commit", async () => {
  const { service, taskRecord, set } = setup();
  set.handoffs.latestPublished = async () => null;
  const headSha = "d".repeat(40);
  await service.record(human, task.id, { headSha, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha }] });
  taskRecord.criteria = [{ number: 1, text: "Download", proof: { number: 1, headSha, type: "NOTE", value: "Checked" } }];
  await assert.rejects(service.approve(codex, task.id, headSha), /Criterion 1 must be accepted/);
  taskRecord.criteria[0].review = { number: 1, headSha, decision: "ACCEPTED", reviewerId: "owner-1" };
  await service.approve(codex, task.id, headSha);
  taskRecord.criteria[0].review.headSha = "a".repeat(40);
  await assert.rejects(service.merge(human, task.id, headSha), /Criterion 1 must be accepted/);
});

test("head changes invalidate prior approval and only matching checks can approve", async () => {
  const { service } = setup();
  await service.record(human, task.id, { headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }] });
  await service.approve(codex, task.id, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  await service.record(human, task.id, { headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }] });
  await assert.rejects(() => service.merge(human, task.id, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), /Codex approval/);
});

test("merge requires Codex approval and human authorization, then records merged evidence", async () => {
  const { service } = setup(); const head = "cccccccccccccccccccccccccccccccccccccccc";
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality", "MySQL"], checks: [{ name: "Quality", status: "PASS", headSha: head }, { name: "MySQL", status: "PASS", headSha: head }] });
  await assert.rejects(() => service.approve(human, task.id, head), /task:gate:approve/);
  await service.approve(codex, task.id, head);
  const merged = await service.merge(human, task.id, head);
  assert.equal(merged.mergedHeadSha, head);
});

test("gate evidence requires configured checks and every check to pass before approval", async () => {
  const { service } = setup();
  const head = "dddddddddddddddddddddddddddddddddddddddd";
  await assert.rejects(() => service.record(human, task.id, { headSha: head, requiredChecks: [], checks: [] }), /At least one required/);
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "FAIL", headSha: head }] });
  await assert.rejects(() => service.approve(codex, task.id, head), /not passing/);
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PENDING", headSha: head }] });
  await assert.rejects(() => service.approve(codex, task.id, head), /not passing/);
});

test("gate approval requires configured artifact types for the current head", async () => {
  const { service, artifacts } = setup(); const head = "abababababababababababababababababababab";
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], requiredArtifactTypes: ["TEST_RESULT", "COMMIT"], checks: [{ name: "Quality", status: "PASS", headSha: head }] });
  artifacts.push({ type: "TEST_RESULT", headSha: head });
  await assert.rejects(() => service.approve(codex, task.id, head), /COMMIT/);
  artifacts.push({ type: "COMMIT", headSha: head });
  const approved = await service.approve(codex, task.id, head);
  assert.equal(approved.approvedHeadSha, head);
});

test("ordinary project members cannot fabricate gate evidence", async () => {
  const { service } = setup();
  const member = { actor: { userId: "member-1", kind: "HUMAN" as const, role: "MEMBER" as const, name: "Member", tokenScopes: null } };
  await assert.rejects(() => service.record(member, task.id, { headSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }] }), /authorized CI agent/);
});

test("approval is blocked by unresolved P1 findings", async () => {
  const { service, findings } = setup(); const head = "ffffffffffffffffffffffffffffffffffffffff";
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: head }] });
  findings.push({ id: "finding-1", severity: "P1", disposition: "OPEN" });
  await assert.rejects(() => service.approve(codex, task.id, head), /Blocking review findings/);
  findings[0].disposition = "ACCEPTED";
  await service.approve(codex, task.id, head);
});

test("independent review denies self-review, enforces allowed reviewers and quorum", async () => {
  const policy = { requireIndependentReview: true, requiredReviewerCount: 2, allowedReviewerAgentIds: ["implementer-1", "codex-1", "codex-2"] };
  const { service } = setup(policy); const head = "1111111111111111111111111111111111111111";
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: head }] });
  const implementer = { actor: { ...codex.actor, userId: "implementer-1" } };
  await assert.rejects(() => service.approve(implementer, task.id, head), /cannot approve its own work/);
  const unauthorized = { actor: { ...codex.actor, userId: "codex-3" } };
  await assert.rejects(() => service.approve(unauthorized, task.id, head), /not allowed/);
  const first = await service.approve(codex, task.id, head);
  assert.equal(first.approvedHeadSha, null);
  const second = await service.approve({ actor: { ...codex.actor, userId: "codex-2" } }, task.id, head);
  assert.equal(second.approvedHeadSha, head);
  assert.equal(second.approvals.length, 2);
});

test("merge revalidates the current project review policy", async () => {
  const policy = { requireIndependentReview: true, requiredReviewerCount: 1, allowedReviewerAgentIds: ["codex-1", "codex-2"] };
  const { service } = setup(policy); const head = "2222222222222222222222222222222222222222";
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: head }] });
  await service.approve(codex, task.id, head);
  policy.requiredReviewerCount = 2;
  await assert.rejects(() => service.merge(human, task.id, head), /requires 2 eligible agent approval/);
});

test("approval quorum ignores reviewers that become ineligible", async () => {
  const policy = { requireIndependentReview: false, requiredReviewerCount: 1, allowedReviewerAgentIds: [] as string[] };
  const { service } = setup(policy); const head = "3333333333333333333333333333333333333333";
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: head }] });
  const initiallyApproved = await service.approve(codex, task.id, head);
  assert.equal(initiallyApproved.approvedHeadSha, head);
  policy.requiredReviewerCount = 2;
  policy.allowedReviewerAgentIds = ["codex-2", "codex-3"];
  const oneEligibleReviewer = await service.approve({ actor: { ...codex.actor, userId: "codex-2" } }, task.id, head);
  assert.equal(oneEligibleReviewer.approvedHeadSha, null);
  const quorum = await service.approve({ actor: { ...codex.actor, userId: "codex-3" } }, task.id, head);
  assert.equal(quorum.approvedHeadSha, head);
});

const worker = { actor: { userId: "merge-worker", kind: "AGENT" as const, role: "MEMBER" as const, tokenScopes: ["task:gate:execute"] } };
const binding = { headSha: "a".repeat(40), pullRequestUrl: "https://github.com/example/repo/pull/1", baseRef: "main" };
const evidence = { ...binding, requiredChecks: ["CI"], checks: [{ name: "CI", headSha: binding.headSha, status: "PASS" as const }] };

test("human authorization waits for CI and only worker confirmation marks the task merged", async () => {
  const { service, taskRecord } = setup();
  await service.record(human, task.id, evidence);
  await service.approve(codex, task.id, binding.headSha);
  await service.record(human, task.id, { ...evidence, checks: [{ ...evidence.checks[0], status: "PENDING" }] });
  await service.merge(human, task.id, binding.headSha);
  assert.equal(taskRecord.pullRequestState, "OPEN");
  await assert.rejects(service.execute(worker, task.id, binding), /not passing/);
  await service.record(human, task.id, evidence);
  await service.execute(worker, task.id, binding);
  await service.result(worker, task.id, { ...binding, status: "FAILED", error: "GITHUB_ERROR" });
  assert.equal(taskRecord.pullRequestState, "OPEN");
  await assert.rejects(service.execute(worker, task.id, binding), /human must retry/);
  const retry = await service.merge(human, task.id, binding.headSha);
  assert.equal(retry.delivery?.status, "WAITING");
  await service.execute(worker, task.id, binding);
  const result = await service.result(worker, task.id, { ...binding, status: "MERGED" });
  assert.equal(taskRecord.pullRequestState, "MERGED");
  assert.ok(result.delivery?.confirmedAt);
  const delayedFailure = await service.result(worker, task.id, { ...binding, status: "FAILED", error: "GITHUB_ERROR" });
  assert.equal(delayedFailure.delivery?.status, "MERGED");
});

test("worker cannot authorize or approve, humans cannot report execution results", async () => {
  const { service } = setup();
  await service.record(human, task.id, evidence);
  await assert.rejects(service.merge(worker, task.id, binding.headSha), /Only a project owner/);
  await assert.rejects(service.approve(worker, task.id, binding.headSha), /task:gate:approve/);
  await assert.rejects(service.result(human, task.id, { ...binding, status: "MERGED" }), /dedicated merge worker/);
  await assert.rejects(service.execute(worker, task.id, binding), /authorization and agent approval/);
});

test("PR target changes clear approvals including partial reviewer quorum", async () => {
  const { service } = setup({ ...project.reviewPolicy, requiredReviewerCount: 2 });
  await service.record(human, task.id, evidence);
  await service.approve(codex, task.id, binding.headSha);
  const changed = await service.record(human, task.id, { ...evidence, baseRef: "release" });
  assert.equal(changed.approvals.length, 0);
  assert.equal(changed.mergedHeadSha, null);
  await assert.rejects(service.merge(human, task.id, binding.headSha), /approval/);
});

test("stale results, changed PRs, findings and review policy block execution", async () => {
  const policy = { ...project.reviewPolicy };
  const { service, findings, taskRecord } = setup(policy);
  await service.record(human, task.id, evidence);
  await service.approve(codex, task.id, binding.headSha);
  await service.merge(human, task.id, binding.headSha);
  await assert.rejects(service.result(worker, task.id, { ...binding, headSha: "b".repeat(40), status: "MERGED" }), /head changed/);
  policy.requiredReviewerCount = 2;
  await assert.rejects(service.execute(worker, task.id, binding), /additional eligible approvals/);
  policy.requiredReviewerCount = 1;
  findings.push({ severity: "P1", disposition: "OPEN" });
  await assert.rejects(service.execute(worker, task.id, binding), /Blocking review/);
  findings.length = 0;
  taskRecord.pullRequestUrl = "https://github.com/example/repo/pull/2";
  await assert.rejects(service.execute(worker, task.id, binding), /PR or target branch/);
});

test("a task cancelled during pending CI cannot be authorized, executed or marked failed", async () => {
  const { service, taskRecord } = setup();
  await service.record(human, task.id, evidence);
  await service.approve(codex, task.id, binding.headSha);
  await service.record(human, task.id, { ...evidence, checks: [{ ...evidence.checks[0], status: "PENDING" }] });
  await service.merge(human, task.id, binding.headSha);
  taskRecord.status = "CANCELLED";
  await service.record(human, task.id, evidence);
  await assert.rejects(service.execute(worker, task.id, binding), /task is cancelled/);
  await assert.rejects(service.merge(human, task.id, binding.headSha), /task is cancelled/);
  assert.equal(taskRecord.pullRequestState, "OPEN");
});

test("new commits and targets on a cancelled task do not reopen it", async () => {
  const { service, taskRecord } = setup();
  await service.record(human, task.id, evidence);
  taskRecord.status = "CANCELLED";
  const next = "b".repeat(40);
  const changed = await service.record(human, task.id, { ...evidence, headSha: next, checks: [{ ...evidence.checks[0], headSha: next }] });
  assert.equal(changed.headSha, next);
  assert.equal(taskRecord.status, "CANCELLED");
  await service.record(human, task.id, { ...evidence, headSha: next, baseRef: "release", checks: [{ ...evidence.checks[0], headSha: next }] });
  assert.equal(taskRecord.status, "CANCELLED");
});

test("wrong PR base reports the expected target once across sweeps", async () => {
  const { service, updates } = setup();
  for (let i = 0; i < 2; i++) await service.record(human, task.id, { ...evidence, baseRef: "release" });
  assert.equal(updates.length, 1);
  assert.match(updates[0].body, /Retarget the pull request to main/);
});

test("strict provider checks reject missing and matching labels and recheck approvals before merge", async () => {
  const policy = { ...project.reviewPolicy, differentProvider: "require" };
  const { service, set, updates } = setup(policy);
  const headSha = "a".repeat(40);
  const author = { id: "run-1", executedById: "implementer-1", provider: "North", model: "one" };
  const review = { kind: "REVIEW", status: "RUNNING", leaseOwner: codex.actor.userId, provider: "", model: "two" };
  set.runs.findById = async () => author as never;
  set.runs.listForTask = async () => [review as never];
  await service.record(human, task.id, evidence);
  await assert.rejects(service.approve(codex, task.id, headSha), /not recorded/);
  review.provider = " north ";
  await assert.rejects(service.approve(codex, task.id, headSha), /different provider/);
  policy.differentProvider = "prefer";
  await service.approve(codex, task.id, headSha);
  assert.match(updates[0].body, /fallback/);
  policy.differentProvider = "require";
  review.provider = "South";
  await assert.rejects(service.merge(human, task.id, headSha), /eligible/);
  await set.gates.invalidateApprovals(task.id);
  await service.approve(codex, task.id, headSha);
  const original = { kind: "IMPLEMENTATION", executedById: "first", provider: "South" };
  set.runs.listForTask = async () => [review, { ...author, kind: "FIX" }, original] as never;
  await assert.rejects(service.merge(human, task.id, headSha), /eligible/);
  await assert.rejects(service.approve(codex, task.id, headSha), /different provider/);
  original.provider = "";
  await assert.rejects(service.approve(codex, task.id, headSha), /not recorded/);
  original.provider = "West";
  assert.equal((await service.merge(human, task.id, headSha)).mergedHeadSha, headSha);
  Object.assign(original, { priorContributors: [{ agentId: "earlier", provider: "South" }] });
  await assert.rejects(service.execute(worker, task.id, binding), /eligible/);
});

test("review routing prefers different providers and never falls back to an author", async () => {
  const { chooseReviewer } = await import("../src/application/review-provider.js");
  const { set } = setup();
  set.runs.latestProvider = async (_, id) => id === "other" ? "South" : "North";
  const policy = { ...project.reviewPolicy, differentProvider: "prefer" as const };
  const runs = [{ kind: "FIX", executedById: "author", provider: "North" } as never];
  const pick = (ids: string[], mode: "prefer" | "require" = "prefer") =>
    chooseReviewer(set, project.id, { ...policy, differentProvider: mode }, runs, ids);
  assert.deepEqual(await pick(["author", "same", "other"]), { id: "other", fallback: false });
  assert.deepEqual(await pick(["author", "same"]), { id: "same", fallback: true });
  assert.equal(await pick(["same"], "require"), null);
  assert.equal(await pick(["author"]), null);
  runs.push({ kind: "IMPLEMENTATION", executedById: "first", provider: "South" } as never);
  assert.equal(await pick(["other"], "require"), null);
  runs.pop();
  Object.assign(runs[0], { priorContributors: [{ agentId: "first", provider: null }] });
  assert.equal(await pick(["other"], "require"), null);
  Object.assign(runs[0], { priorContributors: [], movedFromAgentId: "first", movedFromProvider: "South" });
  assert.equal(await pick(["other"], "require"), null);
});

test("verified paths require human and additional reviewers even when omitted by the agent", async () => {
  const policy = { ...project.reviewPolicy, protectedPaths: [{ pattern: "**/*auth*", requireHuman: true, additionalReviewers: 1 }] };
  const { service, artifacts } = setup(policy);
  const ci = { actor: { ...worker.actor, tokenScopes: ["task:gate:execute", "task:gate:evidence"] } };
  const diff = { paths: ["src/AuthService.ts"], files: 1, lines: 9 };
  artifacts.push({ type: "CHANGED_FILES", headSha: binding.headSha, metadata: { files: ["README.md"] } });
  await service.record(human, task.id, evidence);
  await assert.rejects(service.approve(codex, task.id, binding.headSha), /verified GitHub/);
  await assert.rejects(service.record(human, task.id, { ...evidence, diff }), /dedicated/);
  await service.record(ci, task.id, { ...evidence, diff });
  assert.deepEqual((await service.snapshot(human, task.id)).gate?.risk.matched, diff.paths);
  await assert.rejects(service.approve(codex, task.id, binding.headSha), /human approval/);
  await service.approve(human, task.id, binding.headSha);
  await service.record(ci, task.id, { ...evidence, diff });
  assert.equal((await service.approve(codex, task.id, binding.headSha)).approvedHeadSha, null);
  await assert.rejects(service.merge(human, task.id, binding.headSha), /Codex approval/);
  await service.approve({ actor: { ...codex.actor, userId: "second" } }, task.id, binding.headSha);
  await service.merge(human, task.id, binding.headSha);
  await service.record(ci, task.id, { ...evidence, diff: { ...diff, lines: 10 } });
  await assert.rejects(service.approve(codex, task.id, binding.headSha), /human approval/);
});

test("size limits and named reviewers are checked again at merge", async () => {
  const policy = { ...project.reviewPolicy, maxChangedFiles: 1, maxChangedLines: 2, protectedPaths: [{ pattern: ".github/workflows/*.yml", reviewerAgentId: "other" }] };
  const { service } = setup(policy);
  const ci = { actor: { ...worker.actor, tokenScopes: ["task:gate:execute", "task:gate:evidence"] } };
  for (const [files, lines] of [[2, 2], [1, 3], [1, 2]]) {
    await service.record(ci, task.id, { ...evidence, diff: { paths: [".github/workflows/test.yml", "README"].slice(0, files), files, lines } });
    if (files > 1 || lines > 2) await assert.rejects(service.approve(codex, task.id, binding.headSha), /limit/);
  }
  await service.approve(codex, task.id, binding.headSha);
  await assert.rejects(service.merge(human, task.id, binding.headSha), /named reviewers/);
});
