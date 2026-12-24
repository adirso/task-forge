import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { AgentPerformanceReport } from "@taskforge/contracts";
import { compareAgents, type AgentPerformanceData } from "../src/application/agent-performance.js";
import { useIsolatedDatabase } from "./support/isolated-database.js";

const day = (value: number, hour = 0) => new Date(Date.UTC(2026, 0, value, hour)).toISOString();
const empty: AgentPerformanceData = { workflow: null, agents: [{ id: "ada", name: "Ada" }, { id: "bob", name: "Bob" }], tasks: [], history: [], statusChanges: [], runs: [], usage: [] };

/** Status steps as [status, enteredAt]; DONE closes the last step, the way TaskForge stores it. */
function story(id: string, steps: Array<[string, string]>) {
  const last = steps.at(-1)!;
  const tracked = steps.filter(([status]) => status !== "DONE");
  return {
    tasks: [{ id, status: last[0], updatedAt: day(28) }],
    history: tracked.map(([status, enteredAt], index) => ({ taskId: id, status, enteredAt, exitedAt: steps[index + 1]?.[1] ?? null })),
  };
}
let runNumber = 0;
const run = (taskId: string, agentId: string | null, input: Partial<AgentPerformanceData["runs"][number]> = {}) => ({ id: `run-${++runNumber}`, taskId, agentId, kind: "IMPLEMENTATION" as const, status: "SUCCEEDED" as const, model: null, attemptCount: 1, createdAt: day(1), completedAt: day(2), ...input });
const cost = (runId: string, costMicros: number | null, model = "unspecified") => ({ runId, model, events: 1, costEvents: costMicros === null ? 0 : 1, costMicros: costMicros ?? 0 });
const data = (...parts: Array<Partial<AgentPerformanceData>>): AgentPerformanceData => ({
  ...empty,
  ...Object.fromEntries((["tasks", "history", "statusChanges", "runs", "usage"] as const).map((key) => [key, parts.flatMap((part) => part[key] ?? [])])),
  workflow: parts.find((part) => part.workflow)?.workflow ?? null,
});
const agent = (report: AgentPerformanceReport, key: string) => report.agents.find((row) => row.key === key);

const firstPass = (id: string, start = 1) => story(id, [["IN_PROGRESS", day(start)], ["READY_FOR_REVIEW", day(start + 1)], ["DONE", day(start + 2)]]);
const fixed = (id: string, start = 1) => story(id, [["IN_PROGRESS", day(start)], ["IN_REVIEW", day(start + 1)], ["FIX_NEEDED", day(start + 2)], ["FIX_IN_PROGRESS", day(start + 2, 1)], ["RE_REVIEW", day(start + 3)], ["FIX_NEEDED", day(start + 4)], ["RE_REVIEW", day(start + 5)], ["APPROVED", day(start + 6)], ["DONE", day(start + 7)]]);

test("approval rate, fix rounds, and time to approval use approved tasks as the sample", () => {
  const report = compareAgents(data(firstPass("a"), fixed("b"), firstPass("c"), { runs: ["a", "b", "c"].map((id) => run(id, "ada")) }), {});
  const row = agent(report, "ada")!;
  assert.equal(row.name, "Ada");
  assert.equal(row.approvedTasks, 3);
  assert.equal(row.firstPassRate, 2 / 3);
  assert.equal(row.averageFixRounds, 2 / 3);
  assert.equal(row.timedTasks, 3);
  assert.equal(row.medianApprovalMs, 2 * 86_400_000, "median of 2, 2, and 6 days");
  assert.equal(agent(report, "bob"), undefined, "agents without work are left out");
});

test("work that was not approved, or never reviewed, is not in the approval sample", () => {
  const report = compareAgents(data(
    story("open", [["IN_PROGRESS", day(1)], ["IN_REVIEW", day(2)]]),
    story("reopened", [["IN_PROGRESS", day(1)], ["IN_REVIEW", day(2)], ["APPROVED", day(3)], ["FIX_NEEDED", day(4)]]),
    story("unreviewed", [["IN_PROGRESS", day(1)], ["DONE", day(2)]]),
    { runs: ["open", "reopened", "unreviewed"].map((id) => run(id, "ada")) },
  ), {});
  const row = agent(report, "ada")!;
  assert.deepEqual([row.approvedTasks, row.firstPassRate, row.averageFixRounds, row.medianApprovalMs], [0, null, null, null]);
  assert.equal(row.finishedTasks, 1);
});

test("a fix requested after approval counts, and approval is the one that lasted", () => {
  const report = compareAgents(data(story("a", [["IN_PROGRESS", day(1)], ["IN_REVIEW", day(2)], ["APPROVED", day(3)], ["FIX_NEEDED", day(4)], ["APPROVED", day(6)]]), { runs: [run("a", "ada")] }), {});
  const row = agent(report, "ada")!;
  assert.deepEqual([row.firstPassRate, row.averageFixRounds, row.medianApprovalMs], [0, 1, 5 * 86_400_000]);
});

test("custom workflow statuses are respected", () => {
  const workflow = { implementationQueue: "TODO", implementationStart: "REFINING", reviewHandoff: "PENDING_DECISION", reviewStart: "IN_REVIEW", approved: "APPROVED", fixNeeded: "IN_PROGRESS", fixStart: "IN_PROGRESS", reReview: "RE_REVIEW" } as const;
  const report = compareAgents(data({ workflow }, story("a", [["REFINING", day(1)], ["IN_PROGRESS", day(2)], ["PENDING_DECISION", day(3)], ["APPROVED", day(5)]]), { runs: [run("a", "ada")] }), {});
  const row = agent(report, "ada")!;
  assert.deepEqual([row.approvedTasks, row.firstPassRate, row.medianApprovalMs], [1, 1, 4 * 86_400_000], "the fix status only counts after review has started");
});

test("a finished task that skipped its history close uses its last change", () => {
  const report = compareAgents(data({ ...story("a", [["IN_PROGRESS", day(1)], ["IN_REVIEW", day(2)]]), tasks: [{ id: "a", status: "DONE", updatedAt: day(5) }], runs: [run("a", "ada")] }), {});
  assert.equal(agent(report, "ada")!.medianApprovalMs, 4 * 86_400_000);
});

test("a finished task without status history is still accounted for", () => {
  const tasks = ["logged", "bare", "ran"].map((id) => ({ id, status: "DONE" as const, updatedAt: day(20) }));
  const input = data({ tasks, statusChanges: [{ taskId: "logged", actorId: "ada", status: "DONE", createdAt: day(3) }], runs: [run("ran", "ada")] });
  const all = compareAgents(input, {});
  assert.deepEqual([all.uncreditedTasks, agent(all, "ada")!.finishedTasks, agent(all, "ada")!.approvedTasks], [2, 1, 0]);
  assert.equal(compareAgents(input, { to: day(4) }).uncreditedTasks, 1, "the activity log dates it better than the last edit");
});

test("failed runs belong to whoever ran them and leave out cancelled and unfinished runs", () => {
  const report = compareAgents(data({ runs: [
    run("a", "ada", { status: "FAILED", model: "small" }), run("a", "ada", { model: "small" }), run("a", "bob", { kind: "REVIEW", model: "large" }),
    run("a", "ada", { status: "CANCELLED" }), run("a", "ada", { status: "RUNNING", completedAt: null }), run("a", null, { status: "FAILED" }),
  ] }), {});
  assert.deepEqual([agent(report, "ada")!.finishedRuns, agent(report, "ada")!.failedRuns, agent(report, "ada")!.failedRunRate], [2, 1, 0.5]);
  assert.deepEqual([agent(report, "bob")!.finishedRuns, agent(report, "bob")!.failedRunRate], [1, 0]);
  assert.deepEqual(report.models.map((row) => [row.key, row.failedRunRate]), [["small", 0.5], ["large", 0]]);
});

test("a task counts for the agent and model whose work first went to review, even after escalation", () => {
  const first = run("a", "ada", { model: "small" });
  const report = compareAgents(data(fixed("a"), { runs: [first, run("a", "bob", { kind: "FIX", model: "large", createdAt: day(3) }), run("a", "bob", { model: "large", createdAt: day(4) })] }), {});
  assert.deepEqual([agent(report, "ada")!.approvedTasks, agent(report, "ada")!.averageFixRounds], [1, 2]);
  assert.deepEqual([agent(report, "bob")!.approvedTasks, agent(report, "bob")!.finishedRuns], [0, 2], "the rescuer keeps its own runs");
  assert.deepEqual(report.models.map((row) => [row.key, row.approvedTasks]), [["small", 1], ["large", 0]]);
});

test("a task reassigned before review counts for the agent that delivered it", () => {
  const report = compareAgents(data(firstPass("a"), { runs: [run("a", "ada", { status: "FAILED" }), run("a", "bob", { createdAt: day(1, 5) })] }), {});
  assert.equal(agent(report, "ada")!.approvedTasks, 0);
  assert.equal(agent(report, "ada")!.failedRuns, 1);
  assert.equal(agent(report, "bob")!.approvedTasks, 1);
});

test("without a run, the agent that sent the task to review is credited and people never are", () => {
  const report = compareAgents(data(firstPass("a"), firstPass("b"), firstPass("c"), { statusChanges: [
    { taskId: "a", actorId: "bob", status: "IN_PROGRESS", createdAt: day(2) }, { taskId: "a", actorId: "ada", status: "READY_FOR_REVIEW", createdAt: day(2) }, { taskId: "a", actorId: "bob", status: "IN_REVIEW", createdAt: day(2) },
    { taskId: "b", actorId: "a-person", status: "READY_FOR_REVIEW", createdAt: day(2) },
  ] }), {});
  assert.equal(agent(report, "ada")!.approvedTasks, 1);
  assert.equal(report.agents.length, 1);
  assert.equal(report.uncreditedTasks, 2);
  assert.deepEqual(report.models.map((row) => [row.key, row.name, row.approvedTasks]), [[null, null, 1]], "its model is unknown, not guessed");
});

test("cost covers the whole task and is null unless every attempt reported it", () => {
  const [a1, a2, b1, b2, c1, d1, free] = [run("a", "ada"), run("a", "bob", { kind: "REVIEW" }), run("b", "ada"), run("b", "ada", { kind: "FIX" }), run("c", "ada", { attemptCount: 2 }), run("d", "bob"), run("e", "ada")] as const;
  const input = data(...["a", "b", "c", "d", "e"].map((id) => firstPass(id)), { runs: [a1, a2, b1, b2, c1, d1, free], usage: [cost(a1.id, 3_000_000), cost(a2.id, 1_000_000), cost(b1.id, 9_000_000), cost(b2.id, null), cost(c1.id, 5_000_000), cost(free.id, 0)] });
  const report = compareAgents(input, {});
  const ada = agent(report, "ada")!;
  assert.deepEqual([ada.finishedTasks, ada.costedTasks, ada.averageCostMicros], [4, 2, 2_000_000], "a (4) and e (a reported 0); b and c have an attempt without a cost");
  const bob = agent(report, "bob")!;
  assert.deepEqual([bob.finishedTasks, bob.costedTasks, bob.averageCostMicros], [1, 0, null]);
});

test("the model falls back to the one in the usage report", () => {
  const [named, unnamed] = [run("a", "ada"), run("b", "ada")];
  const report = compareAgents(data(firstPass("a"), firstPass("b"), { runs: [named, unnamed], usage: [cost(named.id, 1, "opus"), cost(unnamed.id, 1)] }), {});
  assert.deepEqual(report.models.map((row) => [row.key, row.approvedTasks]), [["opus", 1], [null, 1]], "unreported comes last");
});

test("the range includes its start, excludes its end, and applies to approval, finish, and run dates", () => {
  const input = data(firstPass("a", 1), firstPass("b", 10), { runs: [run("a", "ada", { completedAt: day(2) }), run("b", "ada", { createdAt: day(10), completedAt: day(11) })] });
  const counts = (range: { from?: string; to?: string }) => { const row = agent(compareAgents(input, range), "ada"); return row && [row.approvedTasks, row.finishedTasks, row.finishedRuns]; };
  assert.deepEqual(counts({}), [2, 2, 2]);
  assert.deepEqual(counts({ from: day(3), to: day(12) }), [1, 1, 1]);
  assert.deepEqual(counts({ from: day(12) }), [1, 1, 0]);
  assert.equal(counts({ from: day(13) }), undefined);
});

// The rest goes through the real API and database.
const directory = mkdtempSync(path.join(tmpdir(), "taskforge-performance-"));
const dropDatabase = await useIsolatedDatabase(directory);
Object.assign(process.env, { ATTACHMENTS_PATH: path.join(directory, "attachments"), JWT_SECRET: "test-secret-at-least-long-enough", TEST: "1", SENSITIVE_RATE_LIMIT: "10000" });
const { db } = await import("../src/db/database.js");
const { buildApp } = await import("../src/app.js");
const { createJwt } = await import("../src/lib/auth.js");
const app = await buildApp();
const [adminId, memberId, outsiderId, agentId, reviewerId] = Array.from({ length: 5 }, () => randomUUID());
const jwt = (id: string, role: "ADMIN" | "MEMBER") => ({ authorization: `Bearer ${createJwt({ id, kind: "HUMAN", role })}` });
const admin = jwt(adminId!, "ADMIN");
let projectId = "";
let otherId = "";

async function api<T = any>(method: "GET" | "POST" | "PATCH" | "PUT", url: string, headers: Record<string, string>, payload?: object): Promise<T> {
  const response = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  assert.ok(response.statusCode < 300, `${method} ${url}: ${response.body}`);
  return (response.body ? response.json() : undefined) as T;
}
const tokenFor = async (userId: string) => ({ authorization: `Bearer ${(await api("POST", `/api/users/${userId}/tokens`, admin, { name: "test", expiresInDays: 1 })).token}` });
const report = async (headers: Record<string, string>, query = "") => (await api<{ performance: AgentPerformanceReport }>("GET", `/api/projects/${projectId}/agent-performance${query}`, headers)).performance;

before(async () => {
  await app.ready();
  for (const [id, name, kind, role] of [[adminId, "Admin", "HUMAN", "ADMIN"], [memberId, "Member", "HUMAN", "MEMBER"], [outsiderId, "Outsider", "HUMAN", "MEMBER"], [agentId, "Builder", "AGENT", "MEMBER"], [reviewerId, "Reviewer", "AGENT", "MEMBER"]])
    await db.prepare("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, `${id}@example.com`, name, kind, role, new Date().toISOString());
  projectId = (await api("POST", "/api/projects", admin, { key: "PERF", name: "Performance", description: "" })).project.id;
  otherId = (await api("POST", "/api/projects", admin, { key: "OTHR", name: "Other", description: "" })).project.id;
  for (const userId of [memberId, agentId, reviewerId]) await api("POST", `/api/projects/${projectId}/members`, admin, { userId });
  await api("POST", `/api/projects/${otherId}/members`, admin, { userId: agentId });
});
after(async () => {
  await app.close();
  await db.close();
  await dropDatabase();
  rmSync(directory, { recursive: true, force: true });
});

test("a project member sees recorded work, and other projects stay out of it", async () => {
  const builder = await tokenFor(agentId!);
  for (const project of [projectId, otherId]) {
    const { task } = await api("POST", `/api/projects/${project}/tasks`, admin, { title: "Work", status: "TODO", assigneeId: agentId });
    const { run: created } = await api("POST", `/api/tasks/${task.id}/runs`, admin, { kind: "IMPLEMENTATION" });
    const { run: claimed } = await api("POST", `/api/runs/${created.id}/claim`, builder, {});
    await api("PUT", `/api/runs/${created.id}/model`, builder, { model: "opus", controlVersion: claimed.controlVersion });
    await api("PATCH", `/api/tasks/${task.id}`, builder, { status: "IN_PROGRESS" });
    await api("POST", `/api/runs/${created.id}/usage`, builder, { eventId: "one", provider: "fake", model: "opus", inputTokens: 1, outputTokens: 1, costMicros: 2_500_000, runtimeMs: 5 });
    await api("PATCH", `/api/tasks/${task.id}`, builder, { status: "IN_REVIEW" });
    await api("POST", `/api/runs/${created.id}/complete`, builder, { status: "SUCCEEDED", controlVersion: claimed.controlVersion });
    await api("PATCH", `/api/tasks/${task.id}`, admin, { status: "DONE" });
  }
  // No run at all: only the activity log knows who did it.
  const { task } = await api("POST", `/api/projects/${projectId}/tasks`, admin, { title: "By hand", status: "IN_PROGRESS" });
  await api("PATCH", `/api/tasks/${task.id}`, await tokenFor(reviewerId!), { status: "IN_REVIEW" });
  await api("PATCH", `/api/tasks/${task.id}`, admin, { status: "DONE" });

  const result = await report(jwt(memberId!, "MEMBER"));
  const row = agent(result, agentId!)!;
  assert.deepEqual([row.name, row.approvedTasks, row.firstPassRate, row.finishedRuns, row.failedRunRate, row.costedTasks, row.averageCostMicros], ["Builder", 1, 1, 1, 0, 1, 2_500_000]);
  assert.deepEqual([agent(result, reviewerId!)!.finishedTasks, agent(result, reviewerId!)!.averageCostMicros], [1, null]);
  assert.deepEqual(result.models.map((model) => model.key), ["opus", null]);
  assert.deepEqual(await report(builder), result, "agent members can read it too");
});

test("the date filter reaches the query and bad ranges are rejected", async () => {
  assert.deepEqual(await report(admin, `?to=${day(1)}`), { agents: [], models: [], uncreditedTasks: 0 });
  assert.equal((await report(admin, `?from=${day(1)}`)).agents.length, 2);
  for (const query of ["?from=yesterday", `?from=${day(3)}&to=${day(2)}`]) assert.equal((await app.inject({ url: `/api/projects/${projectId}/agent-performance${query}`, headers: admin })).statusCode, 400, query);
});

test("only project members can read it", async () => {
  const url = `/api/projects/${projectId}/agent-performance`;
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: jwt(outsiderId!, "MEMBER") })).statusCode, 403);
  assert.equal((await app.inject({ url: `/api/projects/${randomUUID()}/agent-performance`, headers: admin })).statusCode, 404);
  const { user } = await api("POST", "/api/users/integrations", admin, { name: "Reader" });
  await api("POST", `/api/projects/${projectId}/members`, admin, { userId: user.id });
  assert.equal((await app.inject({ url, headers: await tokenFor(user.id) })).statusCode, 403, "integrations keep their allow-list");
});
