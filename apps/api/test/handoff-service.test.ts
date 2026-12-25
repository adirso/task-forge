import assert from "node:assert/strict";
import test from "node:test";
import { AgentHandoffApplicationService } from "../src/application/handoff-service.js";
import type { RepositorySet, UnitOfWork } from "../src/application/repositories.js";

const run = { id: "run-1", taskId: "task-1", projectId: "project-1", status: "RUNNING", leaseOwner: "agent-1" } as never;
const project = { id: "project-1", ownerId: "owner-1" } as never;
const context = { actor: { userId: "agent-1", kind: "AGENT", role: "MEMBER", tokenScopes: null } } as never;

const published = { branch: "agent/task", headSha: "a".repeat(40), branchPublished: true, pullRequestUrl: "https://github.com/example/repo/pull/1", pullRequestTitle: "Implement task", pullRequestState: "OPEN" as const, status: "PUBLISHED" as const, lastError: null };

function setup(initial: Record<string, unknown> = {}) {
  let saved: any = null;
  const state = { task: { id: "task-1", projectId: "project-1", branch: null, pullRequestUrl: null, pullRequestTitle: null, pullRequestState: null, ...initial } as Record<string, unknown>, activity: [] as any[] };
  const repositories = {
    runs: { findById: async () => run }, projects: { findById: async () => project }, memberships: { isMember: async () => true },
    handoffs: { findByRun: async () => saved, save: async (value: any) => (saved = value) },
    tasks: { findById: async () => state.task, update: async (_id: string, input: object) => (state.task = { ...state.task, ...input }) },
    activity: { record: async (event: any) => { state.activity.push(event); } },
  } as unknown as RepositorySet;
  const unit: UnitOfWork = { run: async (work) => work(repositories) };
  return { state, service: new AgentHandoffApplicationService(unit, () => "2026-08-26T00:00:00.000Z") };
}

test("a published handoff fills the task's pull request once", async () => {
  const { service, state } = setup();
  await service.save(context, "run-1", { ...published, status: "PENDING" });
  assert.equal(state.task.pullRequestUrl, null);
  await service.save(context, "run-1", published);
  await service.save(context, "run-1", published);
  const details = { branch: "agent/task", pullRequestUrl: published.pullRequestUrl, pullRequestTitle: "Implement task", pullRequestState: "OPEN" };
  assert.deepEqual(state.task, { id: "task-1", projectId: "project-1", ...details });
  assert.deepEqual(state.activity, [{ projectId: "project-1", taskId: "task-1", actorId: "agent-1", action: "task.pull_request_recorded", metadata: { runId: "run-1", ...details } }]);
});

test("a published handoff without a title keeps it only for the same pull request, and never reopens a merge", async () => {
  const same = setup({ branch: "agent/task", pullRequestUrl: published.pullRequestUrl, pullRequestTitle: "Current title", pullRequestState: "MERGED" });
  await same.service.save(context, "run-1", { ...published, pullRequestTitle: null });
  assert.equal(same.state.task.pullRequestTitle, "Current title");
  assert.equal(same.state.task.pullRequestState, "MERGED");
  assert.equal(same.state.activity.length, 0);
  const other = setup({ pullRequestUrl: "https://github.com/example/repo/pull/9", pullRequestTitle: "Old title", pullRequestState: "MERGED" });
  await other.service.save(context, "run-1", { ...published, pullRequestTitle: null });
  assert.equal(other.state.task.pullRequestTitle, null);
  assert.equal(other.state.task.pullRequestState, "OPEN");
});

test("handoff checkpoints are idempotent and validate publication evidence", async () => {
  const { service } = setup();
  await assert.rejects(() => service.validate(context, "run-1"), /Review handoff requires/);
  const input = { branch: "agent/task", headSha: "a".repeat(40), branchPublished: true, pullRequestUrl: "https://github.com/example/repo/pull/1", pullRequestTitle: "Implement task", pullRequestState: "OPEN" as const, status: "PUBLISHED" as const, lastError: null };
  const first = await service.save(context, "run-1", input);
  const second = await service.save(context, "run-1", input);
  assert.equal(first.runId, second.runId);
  assert.equal((await service.validate(context, "run-1")).headSha, "a".repeat(40));
});

test("incomplete handoffs remain pending and redact diagnostic secrets", async () => {
  let saved: any = null;
  const repositories = { runs: { findById: async () => run }, projects: { findById: async () => project }, memberships: { isMember: async () => true }, handoffs: { findByRun: async () => saved, save: async (value: any) => (saved = value) } } as unknown as RepositorySet;
  const unit: UnitOfWork = { run: async (work) => work(repositories) };
  const service = new AgentHandoffApplicationService(unit);
  const result = await service.save(context, "run-1", { branch: "agent/task", headSha: null, branchPublished: false, pullRequestUrl: null, pullRequestTitle: null, pullRequestState: null, status: "FAILED", lastError: "Authorization: Bearer tf_secret-value" });
  assert.equal(result.status, "FAILED");
  assert.match(result.lastError ?? "", /\[REDACTED\]/);
  assert.doesNotMatch(result.lastError ?? "", /tf_secret-value/);
});

test("stale agent cannot overwrite a handoff after lease ownership changes", async () => {
  const repositories = { runs: { findById: async () => ({ ...run, leaseOwner: "new-agent" }) }, projects: { findById: async () => project }, memberships: { isMember: async () => true }, handoffs: { findByRun: async () => null, save: async (value: any) => value } } as unknown as RepositorySet;
  const unit: UnitOfWork = { run: async (work) => work(repositories) };
  const service = new AgentHandoffApplicationService(unit);
  await assert.rejects(() => service.save(context, "run-1", { branch: "agent/task", headSha: null, branchPublished: false, pullRequestUrl: null, pullRequestTitle: null, pullRequestState: null, status: "PENDING", lastError: null }), /lease is not owned/);
});
