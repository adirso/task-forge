import assert from "node:assert/strict";
import { test } from "node:test";
import { TaskGateApplicationService } from "../src/application/gate-service.js";
import type { GateApprovalPolicy, RepositorySet } from "../src/application/repositories.js";

const task = { id: "task-1", projectId: "project-1", creatorId: "owner-1", status: "IN_REVIEW", pullRequestState: "OPEN" } as never;
const project = { id: "project-1", ownerId: "owner-1", availableStatuses: ["IN_REVIEW", "READY_FOR_REVIEW"], reviewPolicy: { requireIndependentReview: false, requiredReviewerCount: 1, allowedReviewerAgentIds: [] as string[] } };
function setup(reviewPolicy = project.reviewPolicy) {
  let gate: any = null; const findings: any[] = []; const artifacts: any[] = [];
  const implementationRun = { id: "run-1", executedById: "implementer-1" };
  const set = { plans: { lockTask: async () => undefined }, projects: { findById: async () => ({ ...project, reviewPolicy }) }, memberships: { isMember: async () => true }, users: { findById: async (id: string) => ({ id, kind: "AGENT" }) }, tasks: { findById: async () => task, update: async (_id: string, input: unknown) => ({ ...task, ...input }) }, handoffs: { findPublishedByTaskHead: async () => ({ runId: "run-1" }) }, runs: { listForTask: async () => [], findById: async () => implementationRun }, findings: { listForTask: async () => findings }, artifacts: { listForTask: async (_taskId: string, headSha?: string) => artifacts.filter((artifact) => !headSha || artifact.headSha === headSha) }, activity: { record: async () => undefined }, gates: {
    findByTask: async () => gate,
    save: async (input: any) => { gate = input; return input; },
    invalidateApprovals: async () => { gate = { ...gate, approvals: [] }; },
    settleApproval: async (_id: string, headSha: string, policy: GateApprovalPolicy) => { const eligible = gate.approvals.filter((item: any) => item.reviewerId !== policy.excludedReviewerId && (!policy.allowedReviewerIds.length || policy.allowedReviewerIds.includes(item.reviewerId))); const latest = eligible.length >= policy.requiredReviewerCount ? eligible.at(-1) : null; gate = { ...gate, approvedHeadSha: latest ? headSha : null, approvedById: latest?.reviewerId ?? null, approvedAt: latest?.approvedAt ?? null }; },
    async approve(id: string, headSha: string, actorId: string, policy: GateApprovalPolicy, now: string) { if (!gate || gate.headSha !== headSha) return null; if (!gate.approvals.some((item: any) => item.reviewerId === actorId)) gate = { ...gate, approvals: [...gate.approvals, { reviewerId: actorId, approvedAt: now }] }; await this.settleApproval(id, headSha, policy); return gate; },
    merge: async (_id: string, headSha: string, actorId: string, now: string) => { if (!gate || gate.headSha !== headSha || gate.approvedHeadSha !== headSha) return null; gate = { ...gate, mergedHeadSha: headSha, mergedById: actorId, mergedAt: now, mergeStatus: "AUTHORIZED" }; return gate; },
  } } as unknown as RepositorySet;
  return { set, findings, artifacts, service: new TaskGateApplicationService({ run: async (work) => work(set) }, () => "2026-08-24T12:00:00.000Z") };
}

const human = { actor: { userId: "owner-1", kind: "HUMAN" as const, role: "ADMIN" as const, name: "Owner", tokenScopes: null } };
const codex = { actor: { userId: "codex-1", kind: "AGENT" as const, role: "MEMBER" as const, name: "Review Agent", tokenScopes: ["task:gate:approve"] as const } };

test("head changes invalidate prior approval and only matching checks can approve", async () => {
  const { service } = setup();
  await service.record(human, task.id, { headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }] });
  await service.approve(codex, task.id, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  await service.record(human, task.id, { headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }] });
  await assert.rejects(() => service.merge(human, task.id, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), /requires 1 eligible agent approval/);
});

test("merge requires agent approval and human authorization, which is not yet a merge", async () => {
  const { service } = setup(); const head = "cccccccccccccccccccccccccccccccccccccccc";
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality", "MySQL"], checks: [{ name: "Quality", status: "PASS", headSha: head }, { name: "MySQL", status: "PASS", headSha: head }] });
  await assert.rejects(() => service.approve(human, task.id, head), /task:gate:approve/);
  await service.approve(codex, task.id, head);
  const merged = await service.merge(human, task.id, head);
  assert.equal(merged.mergedHeadSha, head);
  assert.equal(merged.mergeStatus, "AUTHORIZED");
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

test("a person may authorize while checks run, but not when one failed", async () => {
  const { service } = setup(); const head = "4444444444444444444444444444444444444444";
  const report = (status: "PASS" | "FAIL" | "PENDING") => service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status, headSha: head }] });
  await report("PASS");
  await service.approve(codex, task.id, head);
  await report("FAIL");
  await assert.rejects(() => service.merge(human, task.id, head), /failing for this commit: Quality/);
  await report("PENDING");
  assert.equal((await service.merge(human, task.id, head)).mergeStatus, "AUTHORIZED");
  await report("PASS");
  assert.equal((await service.get(human, task.id)).gate?.mergeStatus, "AUTHORIZED", "new results for the same commit keep the decision");
});

test("a new commit, pull request or target branch clears approval and authorization", async () => {
  const head = "5".repeat(40); const next = "6".repeat(40);
  const url = "https://github.com/acme/app/pull/1";
  const evidence = { headSha: head, baseRef: "main", requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS" as const, headSha: head }] };
  for (const change of [{ headSha: next, checks: [{ name: "Quality", status: "PASS" as const, headSha: next }] }, { baseRef: "production" }]) {
    const { service, set } = setup();
    set.tasks.findById = async () => ({ ...(task as object), pullRequestUrl: url }) as never;
    await service.record(human, task.id, { ...evidence, pullRequestUrl: `${url}/` });
    await service.approve(codex, task.id, head);
    await service.merge(human, task.id, head);
    const changed = await service.record(human, task.id, { ...evidence, pullRequestUrl: url, ...change });
    assert.deepEqual([changed.approvals, changed.approvedHeadSha, changed.mergedHeadSha, changed.mergeStatus], [[], null, null, null]);
    await assert.rejects(() => service.merge(human, task.id, changed.headSha), /requires 1 eligible agent approval/);
    await assert.rejects(() => service.record(human, task.id, { ...evidence, pullRequestUrl: "https://github.com/acme/app/pull/2" }), /no longer shows this pull request/);
  }
});

test("a finding sent back for a fix stops blocking once the fix is published", async () => {
  const { service, set, findings } = setup(); const head = "7".repeat(40);
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: head }] });
  findings.push({ id: "finding-1", title: "Broken", severity: "P1", disposition: "FIX_NEEDED", updatedAt: "2026-08-24T10:00:00.000Z" });
  const publishedAt = (updatedAt: string) => { set.handoffs.findPublishedByTaskHead = async () => ({ runId: "run-1", updatedAt }) as never; };
  publishedAt("2026-08-24T09:00:00.000Z");
  await assert.rejects(() => service.approve(codex, task.id, head), /Blocking review findings/);
  publishedAt("2026-08-24T11:00:00.000Z");
  await service.approve(codex, task.id, head);
  findings[0].disposition = "OPEN";
  await assert.rejects(() => service.merge(human, task.id, head), /Unresolved review findings: Broken/);
});

test("a pull request outside the project's repository cannot be authorized", async () => {
  const { service, set } = setup(); const head = "8".repeat(40);
  set.tasks.findById = async () => ({ ...(task as object), pullRequestUrl: "https://github.com/other/app/pull/1" }) as never;
  set.projects.findById = async () => ({ ...project, repoUrl: "git@github.com:acme/app.git" }) as never;
  await service.record(human, task.id, { headSha: head, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha: head }] });
  await service.approve(codex, task.id, head);
  await assert.rejects(() => service.merge(human, task.id, head), /not in this project's repository/);
});
