import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { MAX_PROVIDER_WAITS, type AgentCapabilityProfile, type TaskGate } from "@taskforge/contracts";
import { ApiClient } from "../../smithy/src/api.js";
import { SmithyRunner } from "../../smithy/src/runner.js";
import { sign } from "../../smithy/src/security.js";
import { SqliteJobStore } from "../../smithy/src/store.js";
import type { AgentRunEntity } from "../src/application/models.js";
import { useIsolatedDatabase } from "./support/isolated-database.js";

// The real API and Smithy. Only the provider process, the webhook transport, and the passing of time are replaced.
const testDir = mkdtempSync(join(tmpdir(), "taskforge-recovery-"));
const dropDatabase = await useIsolatedDatabase(testDir);
Object.assign(process.env, { ATTACHMENTS_PATH: join(testDir, "attachments"), JWT_SECRET: "test-secret-at-least-long-enough", TEST: "1", SENSITIVE_RATE_LIMIT: "10000" });

const { db } = await import("../src/db/database.js");
const { buildApp } = await import("../src/app.js");
const { createJwt } = await import("../src/lib/auth.js");
const { resumeWaitingAgentRuns } = await import("../src/routes/runs.js");
const app = await buildApp();
const [ownerId, implementerId, reviewerId, helperId, workerId] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string];
const owner = `Bearer ${createJwt({ id: ownerId, kind: "HUMAN", role: "ADMIN" })}`;
const as = (id: string) => `Bearer ${createJwt({ id, kind: "AGENT", role: "MEMBER" })}`;
let workerToken = "";
let reviewerGateToken = "";
const secret = "recovery-webhook-secret";
const repoUrl = "https://github.com/example/repo";
const workflow = { implementationQueue: "TODO", implementationStart: "IN_PROGRESS", reviewHandoff: "READY_FOR_REVIEW", reviewStart: "IN_REVIEW", approved: "APPROVED", fixNeeded: "FIX_NEEDED", fixStart: "FIX_IN_PROGRESS", reReview: "RE_REVIEW" };
const ready: AgentCapabilityProfile = { provider: "Example", model: "example", repositories: ["*"], skills: [], taskTypes: ["FEATURE"], maxConcurrency: 5, availability: "AVAILABLE", health: "HEALTHY" };

async function request(method: string, url: string, body?: object, authorization = owner) {
  const response = await app.inject({ method: method as "GET", url: `/api${url}`, headers: { authorization, "idempotency-key": randomUUID() }, ...(body ? { payload: body } : {}) });
  return { status: response.statusCode, body: response.body ? response.json() : null };
}
async function call(method: string, url: string, body?: object, authorization = owner) {
  const response = await request(method, url, body, authorization);
  assert.ok(response.status < 300, `${method} ${url}: ${response.status} ${JSON.stringify(response.body)}`);
  return response.body;
}

before(async () => {
  await app.ready();
  for (const [id, name, kind, role] of [[ownerId, "Owner", "HUMAN", "ADMIN"], [implementerId, "Implementer", "AGENT", "MEMBER"], [reviewerId, "Reviewer", "AGENT", "MEMBER"], [helperId, "Helper", "AGENT", "MEMBER"], [workerId, "Merge Worker", "AGENT", "MEMBER"]])
    await db.prepare("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, `${id}@example.com`, name, kind, role, new Date().toISOString());
  for (const [id, label] of [[implementerId, "implementer"], [reviewerId, "reviewer"], [helperId, "helper"]]) {
    await call("PATCH", `/users/${id}/webhook`, { webhookUrl: `https://smithy.example/agents/${label}` });
    await call("POST", `/users/${id}/webhook-secret/rotate`);
  }
  workerToken = `Bearer ${(await call("POST", `/users/${workerId}/tokens`, { name: "Evidence", permissions: ["task:read", "task:gate:evidence", "task:gate:execute"] })).token}`;
  reviewerGateToken = `Bearer ${(await call("POST", `/users/${reviewerId}/tokens`, { name: "Gate", permissions: ["task:gate:approve"] })).token}`;
});
after(async () => { await app.close(); await db.close(); await dropDatabase(); rmSync(testDir, { recursive: true, force: true }); });

let projects = 0;
async function createTask(profiles: Record<string, AgentCapabilityProfile> = {}, settings: object = {}) {
  // Earlier tests must not leave waiting runs or busy agents behind.
  await db.prepare("UPDATE users SET cooldown_until = NULL, cooldown_reason = NULL, capability_profile = NULL").run();
  await db.prepare("UPDATE agent_runs SET status = 'CANCELLED', retry_at = NULL WHERE status IN ('PENDING', 'RUNNING')").run();
  for (const [id, profile] of Object.entries(profiles)) await call("PATCH", `/users/${id}/capabilities`, profile);
  const { project } = await call("POST", "/projects", { key: `R${String.fromCharCode(65 + projects++)}${randomUUID().slice(0, 4)}`.toUpperCase(), name: `Recovery ${projects}`, description: "", color: "#0052CC", repoUrl, localRepoPath: testDir });
  for (const userId of [implementerId, reviewerId, helperId, workerId]) await call("POST", `/projects/${project.id}/members`, { userId, role: "MEMBER" });
  await call("PATCH", `/projects/${project.id}`, { availableStatuses: [...Object.values(workflow), "PENDING_DECISION", "CANCELLED", "DONE"], defaultStatus: "TODO", agentWorkflow: workflow, reviewPolicy: { requireIndependentReview: true, requiredReviewerCount: 1, allowedReviewerAgentIds: [] }, ...settings });
  return newTask(project.id);
}
async function newTask(projectId: string) {
  const { task } = await call("POST", `/projects/${projectId}/tasks`, { title: "Recoverable work", status: "TODO", assigneeId: null, branch: "agent/recovery" });
  await db.prepare("DELETE FROM webhook_deliveries").run();
  await call("PATCH", `/tasks/${task.id}`, { assigneeId: implementerId });
  return { id: task.id as string, projectId };
}
const getTask = async (id: string) => (await call("GET", `/tasks/${id}`)).task as { status: string; assigneeId: string };
const getRuns = async (id: string) => (await call("GET", `/tasks/${id}/runs`)).runs as AgentRunEntity[];
const getNotes = async (id: string) => ((await call("GET", `/tasks/${id}/updates`)).updates as Array<{ body: string }>).map((update) => update.body);
const getGate = async (id: string) => (await call("GET", `/tasks/${id}/gate`)).gate as TaskGate;

type Outcome = { code: number; stdout: string; stderr: string };
const succeed: Outcome = { code: 0, stdout: "done", stderr: "" };
const limited = (resetsAt?: number): Outcome => ({ code: 1, stdout: JSON.stringify({ type: "result", is_error: true, result: `Claude AI usage limit reached${resetsAt ? `|${Math.floor(resetsAt / 1000)}` : ""}` }), stderr: "" });
const fetchApi: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const response = await app.inject({ method: (init.method ?? "GET") as "GET", url: url.pathname + url.search, headers: Object.fromEntries(new Headers(init.headers)), ...(init.body == null ? {} : { payload: String(init.body) }) });
  return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode });
};

/** One Smithy process. Creating another one on the same file is a restart. */
function startSmithy(outcome: (label: string, prompt: string) => Outcome | Promise<Outcome>, file = join(testDir, `${randomUUID()}.sqlite`)) {
  const store = new SqliteJobStore(file);
  const prompts: Array<{ label: string; prompt: string }> = [];
  const agents = { implementer: implementerId, reviewer: reviewerId, helper: helperId };
  const providers = Object.fromEntries(Object.entries(agents).map(([label, id]) => [label, { cmd: `${label} {prompt}`, repo: testDir, webhookSecret: secret, apiToken: as(id).slice(7) }]));
  const runner = new SmithyRunner(providers, (config) => new ApiClient("http://taskforge.test", config.apiToken, fetchApi, async () => {}), async (cmd, prompt) => {
    const label = cmd.split(" ")[0]!;
    prompts.push({ label, prompt });
    return outcome(label, prompt);
  }, Date.now, store);
  const send = async (label: string, body: string) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const response = await runner.handle(label, { "x-taskforge-signature": `t=${timestamp},v1=${sign(secret, timestamp, body)}` }, body);
    assert.equal(response.status, 202);
    for (let attempt = 0; attempt < 500 && store.pending().length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(store.pending().length, 0, "Smithy finished the job");
  };
  /** Deliver what TaskForge has queued, like its webhook dispatcher does. Returns how many messages that were. */
  const deliver = async () => {
    const rows = await db.prepare("SELECT id, agent_id, payload FROM webhook_deliveries WHERE status = 'PENDING' ORDER BY created_at").all() as Array<{ id: string; agent_id: string; payload: string | object }>;
    for (const row of rows) {
      await db.prepare("UPDATE webhook_deliveries SET status = 'DELIVERED' WHERE id = ?").run(row.id);
      await send(Object.entries(agents).find(([, id]) => id === row.agent_id)![0], typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload));
    }
    return rows.length;
  };
  return { file, prompts, send, deliver, stop: () => store.close() };
}
/** Let every wait run out. */
async function passTime() {
  const past = new Date(Date.now() - 1_000).toISOString();
  await db.prepare("UPDATE agent_runs SET retry_at = ? WHERE retry_at IS NOT NULL").run(past);
  await db.prepare("UPDATE users SET cooldown_until = ? WHERE cooldown_until IS NOT NULL").run(past);
  await resumeWaitingAgentRuns();
}

test("a limited run waits until the provider resets, survives a Smithy restart, and stays one run", async () => {
  const task = await createTask();
  const resetsAt = Math.floor(Date.now() / 1000) * 1000 + 3 * 3_600_000;
  const first = startSmithy(() => limited(resetsAt));
  assert.equal(await first.deliver(), 1);
  const [waiting] = await getRuns(task.id);
  assert.equal(waiting!.status, "PENDING");
  assert.equal(waiting!.retryAt, new Date(resetsAt).toISOString());
  assert.match(waiting!.retryReason!, /usage limit reached/);
  assert.equal(waiting!.lastError, null);
  assert.ok((await getNotes(task.id)).some((note) => note.includes(new Date(resetsAt).toISOString()) && /wait 1 of 8/.test(note)));
  assert.ok(!(await getNotes(task.id)).some((note) => /run failed/.test(note)));
  assert.ok(!(await call("GET", "/inbox")).items.some((item: { taskId: string }) => item.taskId === task.id));

  // Too early: nothing starts, and a repeated event for the same step does not create a second run.
  await resumeWaitingAgentRuns();
  assert.equal(await first.deliver(), 0);
  await call("PATCH", `/tasks/${task.id}`, { status: "IN_PROGRESS" });
  await call("PATCH", `/tasks/${task.id}`, { status: "TODO" });
  await first.deliver();
  assert.equal(first.prompts.length, 1);
  assert.equal((await getRuns(task.id)).length, 1);
  first.stop();

  const restarted = startSmithy(() => succeed, first.file);
  // Two servers sweeping at once still offer the run a single time.
  await passTime();
  await resumeWaitingAgentRuns();
  assert.equal(await restarted.deliver(), 1);
  const runs = await getRuns(task.id);
  assert.deepEqual(runs.map((run) => [run.id, run.status, run.retryAt]), [[waiting!.id, "SUCCEEDED", null]]);
  assert.match(restarted.prompts[0]!.prompt, /provider limit interrupted an earlier attempt/);
  assert.equal(runs[0]!.attemptCount, 2);
  assert.equal(runs[0]!.maxAttempts, 4, "the interrupted attempt was given back");
  restarted.stop();
});

test("without a reset time waits back off, and the cap leaves the run for a person", async () => {
  const task = await createTask();
  const smithy = startSmithy(() => limited());
  const minutes: number[] = [];
  await smithy.deliver();
  for (let wait = 1; wait <= MAX_PROVIDER_WAITS; wait += 1) {
    const [run] = await getRuns(task.id);
    assert.equal(run!.status, "PENDING");
    assert.equal(run!.retryCount, wait);
    minutes.push(Math.round((Date.parse(run!.retryAt!) - Date.parse(run!.updatedAt)) / 60_000));
    await passTime();
    await smithy.deliver();
  }
  assert.deepEqual(minutes, [5, 10, 20, 40, 60, 60, 60, 60]);
  const runs = await getRuns(task.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.status, "FAILED");
  assert.match(runs[0]!.lastError!, /already waited 8 times/);
  assert.equal(smithy.prompts.length, MAX_PROVIDER_WAITS + 1);
  assert.ok((await call("GET", "/inbox")).items.some((item: { taskId: string; type: string }) => item.taskId === task.id && item.type === "FAILED_RUN"));
  await passTime();
  assert.equal(await smithy.deliver(), 0);

  // A person's retry starts the count again.
  await call("POST", `/runs/${runs[0]!.id}/interventions`, { action: "RETRY", controlVersion: runs[0]!.controlVersion });
  await smithy.deliver();
  assert.deepEqual((await getRuns(task.id)).map((run) => [run.status, run.retryCount]), [["PENDING", 1]]);
  smithy.stop();
});

test("other work of a limited agent waits without asking the provider, until a person tries again", async () => {
  const task = await createTask();
  const smithy = startSmithy(() => limited());
  await smithy.deliver();
  const second = await newTask(task.projectId);
  await smithy.deliver();
  assert.equal(smithy.prompts.length, 1);
  const [run] = await getRuns(second.id);
  assert.deepEqual([run!.status, run!.attemptCount, run!.retryCount, run!.retryAt], ["PENDING", 0, 0, (await getRuns(task.id))[0]!.retryAt]);
  await call("POST", `/runs/${run!.id}/interventions`, { action: "RESUME", controlVersion: run!.controlVersion });
  await smithy.deliver();
  assert.equal(smithy.prompts.length, 2);
  smithy.stop();
});

test("a waiting run ends when the task is closed or given to someone else", async () => {
  for (const change of [{ status: "CANCELLED" }, { assigneeId: helperId }]) {
    const task = await createTask();
    const smithy = startSmithy(() => limited());
    await smithy.deliver();
    const [run] = await getRuns(task.id);
    await call("PATCH", `/tasks/${task.id}`, change);
    await db.prepare("DELETE FROM webhook_deliveries").run();
    await passTime();
    assert.equal((await getRuns(task.id)).find((item) => item.id === run!.id)!.status, "CANCELLED");
    assert.equal(await smithy.deliver(), 0);
    smithy.stop();
  }
});

/** Publish work the way an agent does, from inside its running run. */
async function handOver(taskId: string, agentId: string, headSha: string, status: string) {
  const run = (await getRuns(taskId)).find((item) => item.status === "RUNNING")!;
  await call("PATCH", `/tasks/${taskId}`, { status: status === "RE_REVIEW" ? "FIX_IN_PROGRESS" : "IN_PROGRESS", runId: run.id }, as(agentId));
  await call("PUT", `/runs/${run.id}/handoff`, { branch: "agent/recovery", headSha, branchPublished: true, pullRequestUrl: `${repoUrl}/pull/1`, pullRequestTitle: "Recoverable work", pullRequestState: "OPEN", status: "PUBLISHED" }, as(agentId));
  await call("POST", `/runs/${run.id}/artifacts`, { type: "CHANGED_FILES", name: "Changed files", headSha, mediaType: "application/json", data: Buffer.from("{}").toString("base64"), metadata: { files: ["README.md"] } }, as(agentId));
  if (status) await call("PATCH", `/tasks/${taskId}`, { status, runId: run.id }, as(agentId));
}
const evidence = (headSha: string, status: "PASS" | "FAIL" | "PENDING", mergeConflict?: boolean) => ({ headSha, pullRequestUrl: `${repoUrl}/pull/1`, baseRef: "main", ...(mergeConflict === undefined ? {} : { mergeConflict }), requiredChecks: ["Quality"], checks: [{ name: "Quality", status, headSha, detailsUrl: "https://github.com/example/repo/actions/runs/7" }] });
const report = (taskId: string, body: object) => call("PUT", `/tasks/${taskId}/gate`, body, workerToken);
const sha = (digit: string) => digit.repeat(40);

test("a limited run moves to another eligible agent, and nobody reviews their own work", async () => {
  // The reviewer has free capacity too, but taking over the code would make it review itself.
  const task = await createTask({ [helperId]: ready, [reviewerId]: ready }, { reviewPolicy: { requireIndependentReview: true, requiredReviewerCount: 1, allowedReviewerAgentIds: [reviewerId] } });
  let limitReviewer = false;
  const smithy = startSmithy(async (label, prompt) => {
    if (label === "implementer") return limited();
    if (label === "helper" && /implementation start/.test(prompt)) await handOver(task.id, helperId, sha("a"), "READY_FOR_REVIEW");
    return label === "reviewer" && limitReviewer ? limited() : succeed;
  });
  await smithy.deliver();
  assert.equal(await smithy.deliver(), 1, "the new agent is told about the run");
  const [run] = await getRuns(task.id);
  assert.deepEqual([run!.status, run!.executedById, run!.movedFromAgentId], ["SUCCEEDED", helperId, implementerId]);
  assert.equal((await getRuns(task.id)).length, 1);
  assert.equal((await getTask(task.id)).assigneeId, helperId);
  assert.ok((await getNotes(task.id)).some((note) => /moved to Helper because of a provider limit/.test(note)));

  // Both agents that may have written code are refused as reviewers.
  await call("PATCH", `/projects/${task.projectId}`, { reviewPolicy: { requireIndependentReview: true, requiredReviewerCount: 1, allowedReviewerAgentIds: [] } });
  await report(task.id, evidence(sha("a"), "PASS"));
  for (const id of [helperId, implementerId]) {
    const { token } = await call("POST", `/users/${id}/tokens`, { name: "Gate", permissions: ["task:gate:approve"] });
    const refused = await request("POST", `/tasks/${task.id}/gate/approve`, { headSha: sha("a") }, `Bearer ${token}`);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /cannot approve its own work/);
  }

  // The author is free and the implementer was the author's predecessor, so a limited reviewer waits.
  limitReviewer = true;
  await db.prepare("UPDATE users SET cooldown_until = NULL").run();
  await call("PATCH", `/users/${implementerId}/capabilities`, ready);
  await call("PATCH", `/tasks/${task.id}`, { assigneeId: reviewerId });
  await smithy.deliver();
  const review = (await getRuns(task.id)).find((item) => item.kind === "REVIEW")!;
  assert.deepEqual([review.status, review.assignedAgentId, review.movedFromAgentId, Boolean(review.retryAt)], ["PENDING", reviewerId, null, true]);
  smithy.stop();
});

test("a limit after the hand-over finishes the run instead of repeating it", async () => {
  const task = await createTask();
  const smithy = startSmithy(async () => { await handOver(task.id, implementerId, sha("a"), "READY_FOR_REVIEW"); return limited(); });
  await smithy.deliver();
  assert.deepEqual((await getRuns(task.id)).map((run) => [run.status, run.retryAt]), [["SUCCEEDED", null]]);
  assert.equal((await getTask(task.id)).status, "READY_FOR_REVIEW");
  smithy.stop();
});

/** A task whose first commit was approved and authorized for merging. */
async function authorizedTask(next: (label: string) => Promise<Outcome>) {
  const task = await createTask();
  let started = false;
  const smithy = startSmithy(async (label) => {
    if (started) return next(label);
    started = true;
    await handOver(task.id, implementerId, sha("a"), "READY_FOR_REVIEW");
    return succeed;
  });
  await smithy.deliver();
  await report(task.id, evidence(sha("a"), "PASS", false));
  await call("PATCH", `/tasks/${task.id}`, { assigneeId: reviewerId, status: "APPROVED" });
  await db.prepare("DELETE FROM webhook_deliveries").run();
  await call("POST", `/tasks/${task.id}/gate/approve`, { headSha: sha("a") }, reviewerGateToken);
  await call("POST", `/tasks/${task.id}/gate/merge`, { headSha: sha("a") });
  return { task, smithy };
}

/** The newest run is a repair that nobody can start before it is due. */
async function expectScheduled(taskId: string, smithy: ReturnType<typeof startSmithy>, minutes: number, reason: RegExp) {
  const [run] = await getRuns(taskId);
  assert.deepEqual([run!.kind, run!.status, run!.attemptCount], ["FIX", "PENDING", 0]);
  assert.equal(Date.parse(run!.retryAt!) - Date.parse(run!.createdAt), minutes * 60_000);
  assert.match(run!.repairReason!, reason);
  assert.ok((await getNotes(taskId)).some((note) => note.includes(`starts by itself at ${run!.retryAt}`)));
  await resumeWaitingAgentRuns();
  assert.equal(await smithy.deliver(), 0);
  assert.match((await request("POST", `/runs/${run!.id}/claim`, {}, as(implementerId))).body.error, /waits for its automatic repair until/);
  return run!;
}

test("failed checks get one repair with the error, a fresh approval, and then a person", async () => {
  let task = { id: "", projectId: "" };
  const fixture = await authorizedTask(async () => { await handOver(task.id, implementerId, sha("b"), "RE_REVIEW"); return succeed; });
  task = fixture.task;
  const { smithy } = fixture;
  await report(task.id, evidence(sha("a"), "PENDING"));
  assert.equal((await getTask(task.id)).status, "APPROVED");
  await report(task.id, evidence(sha("a"), "FAIL"));
  // The worker reports every few seconds; that must not start another repair.
  await report(task.id, evidence(sha("a"), "FAIL"));
  assert.deepEqual([(await getTask(task.id)).status, (await getTask(task.id)).assigneeId], ["FIX_NEEDED", implementerId]);
  let gate = await getGate(task.id);
  assert.deepEqual([gate.approvedHeadSha, gate.mergedHeadSha, gate.approvals.length, gate.repair!.attempts.CHECKS], [null, null, 0, 1]);
  await expectScheduled(task.id, smithy, 5, /Required checks failed/);
  await passTime();
  assert.equal(await smithy.deliver(), 1);
  assert.match(smithy.prompts.at(-1)!.prompt, /Repair needed: Required checks failed on commit a{40}: Quality \(https:\/\/github\.com\/example\/repo\/actions\/runs\/7\)/);
  const runs = await getRuns(task.id);
  assert.deepEqual(runs.map((run) => [run.kind, run.status, run.repairKind]), [["FIX", "SUCCEEDED", "CHECKS"], ["IMPLEMENTATION", "SUCCEEDED", null]]);

  // The new commit stays with the reviewer and needs its own approval.
  await report(task.id, evidence(sha("b"), "PENDING"));
  assert.equal((await getTask(task.id)).status, "RE_REVIEW");
  assert.equal((await request("POST", `/tasks/${task.id}/gate/merge`, { headSha: sha("b") })).status, 400);

  await report(task.id, evidence(sha("b"), "FAIL"));
  await report(task.id, evidence(sha("b"), "FAIL"));
  assert.equal((await getTask(task.id)).status, "PENDING_DECISION");
  assert.equal((await getRuns(task.id)).length, 2);
  gate = await getGate(task.id);
  assert.equal(gate.repair!.latest!.status, "STOPPED");
  assert.match(gate.repair!.latest!.reason, /already repaired 1 time in a row/);
  assert.equal((await getNotes(task.id)).filter((note) => /needs a person/.test(note)).length, 1);
  assert.ok((await call("GET", "/notifications")).notifications.some((item: { taskId: string; title: string }) => item.taskId === task.id && /needs your help/.test(item.title)));

  // Checks that pass start the count again.
  await report(task.id, evidence(sha("b"), "PASS"));
  gate = await getGate(task.id);
  assert.deepEqual([gate.repair!.attempts.CHECKS, gate.repair!.latest], [0, null]);
  smithy.stop();
});

test("merge conflicts go back for repair twice in a row, and an outdated commit cannot merge meanwhile", async () => {
  let task = { id: "", projectId: "" };
  const heads = ["b", "c"];
  const fixture = await authorizedTask(async () => { await handOver(task.id, implementerId, sha(heads.shift()!), "RE_REVIEW"); return succeed; });
  task = fixture.task;
  const { smithy } = fixture;
  for (const [attempt, head] of [[1, "a"], [2, "b"]] as const) {
    await report(task.id, evidence(sha(head), "PASS", true));
    assert.equal((await getTask(task.id)).status, "FIX_NEEDED");
    assert.equal((await getGate(task.id)).repair!.attempts.CONFLICT, attempt);
    // The conflict vanishing because the target moved does not revive the old approval.
    assert.equal((await request("POST", `/tasks/${task.id}/gate/execute`, { headSha: sha(head), pullRequestUrl: `${repoUrl}/pull/1`, baseRef: "main" }, workerToken)).status, 400);
    await report(task.id, evidence(sha(head), "PASS", true));
    await expectScheduled(task.id, smithy, 5 * attempt, /has merge conflicts/);
    await passTime();
    assert.equal(await smithy.deliver(), 1);
    assert.match(smithy.prompts.at(-1)!.prompt, new RegExp(`Repair needed: Commit ${sha(head)} has merge conflicts with main`));
    // GitHub has not worked out the new commit yet.
    await report(task.id, evidence(sha(heads.length ? "b" : "c"), "PENDING"));
  }
  assert.equal((await getTask(task.id)).status, "RE_REVIEW");
  await report(task.id, evidence(sha("c"), "PASS", true));
  assert.equal((await getTask(task.id)).status, "PENDING_DECISION");
  assert.equal((await getRuns(task.id)).filter((run) => run.kind === "FIX").length, 2);
  smithy.stop();
});

test("a repair that meets a provider limit keeps its error while it waits", async () => {
  let task = { id: "", projectId: "" };
  let limits = 1;
  const fixture = await authorizedTask(async () => limits-- > 0 ? limited() : succeed);
  task = fixture.task;
  await report(task.id, evidence(sha("a"), "FAIL"));
  await passTime();
  await fixture.smithy.deliver();
  assert.equal((await getRuns(task.id))[0]!.status, "PENDING");
  await passTime();
  await fixture.smithy.deliver();
  assert.match(fixture.smithy.prompts.at(-1)!.prompt, /Repair needed: Required checks failed/);
  assert.equal((await getRuns(task.id)).filter((run) => run.kind === "FIX").length, 1);
  fixture.smithy.stop();
});

test("a scheduled repair survives restarts and starts once", async () => {
  let task = { id: "", projectId: "" };
  const fixture = await authorizedTask(async () => succeed);
  task = fixture.task;
  await report(task.id, evidence(sha("a"), "FAIL"));
  const run = await expectScheduled(task.id, fixture.smithy, 5, /Required checks failed/);
  fixture.smithy.stop();

  const restarted = startSmithy(() => succeed, fixture.smithy.file);
  // An event for the same step finds the scheduled run and leaves it alone.
  assert.equal((await call("POST", `/tasks/${task.id}/runs`, { kind: "FIX" }, as(implementerId))).run.id, run.id);
  await report(task.id, evidence(sha("a"), "FAIL"));
  assert.equal(await restarted.deliver(), 0);
  await passTime();
  await resumeWaitingAgentRuns();
  await report(task.id, evidence(sha("a"), "FAIL"));
  assert.equal(await restarted.deliver(), 1);
  assert.equal(restarted.prompts.length, 1);
  assert.deepEqual((await getRuns(task.id)).filter((item) => item.kind === "FIX").map((item) => [item.id, item.status]), [[run.id, "SUCCEEDED"]]);
  restarted.stop();
});

test("a person can start a scheduled repair now, or move the task on instead", async () => {
  const first = await authorizedTask(async () => succeed);
  await report(first.task.id, evidence(sha("a"), "FAIL"));
  const [run] = await getRuns(first.task.id);
  await call("POST", `/runs/${run!.id}/interventions`, { action: "RESUME", controlVersion: run!.controlVersion });
  assert.equal(await first.smithy.deliver(), 1);
  first.smithy.stop();

  const second = await authorizedTask(async () => succeed);
  await report(second.task.id, evidence(sha("a"), "FAIL"));
  await call("PATCH", `/tasks/${second.task.id}`, { status: "PENDING_DECISION" });
  await db.prepare("DELETE FROM webhook_deliveries").run();
  await passTime();
  assert.equal(await second.smithy.deliver(), 0);
  const [dropped] = await getRuns(second.task.id);
  assert.equal(dropped!.status, "CANCELLED");
  assert.match(dropped!.lastError!, /left the fix step/);
  second.smithy.stop();
});

test("a required check that passed only on an older commit does not reset the repair cap", async () => {
  let task = { id: "", projectId: "" };
  const fixture = await authorizedTask(async () => { await handOver(task.id, implementerId, sha("b"), "RE_REVIEW"); return succeed; });
  task = fixture.task;
  const checks = (lint: [string, string], build: [string, string]) => ({ ...evidence(sha("b"), "PASS"), requiredChecks: ["lint", "build"], checks: [["lint", ...lint], ["build", ...build]].map(([name, status, headSha]) => ({ name, status, headSha })) });
  await report(task.id, evidence(sha("a"), "FAIL"));
  await passTime();
  await fixture.smithy.deliver();
  await report(task.id, checks(["PASS", sha("b")], ["PASS", sha("a")]));
  assert.equal((await getGate(task.id)).repair!.attempts.CHECKS, 1);
  await report(task.id, checks(["PASS", sha("b")], ["FAIL", sha("b")]));
  assert.equal((await getTask(task.id)).status, "PENDING_DECISION");
  assert.equal((await getRuns(task.id)).filter((run) => run.kind === "FIX").length, 1);
  await report(task.id, checks(["PASS", sha("b")], ["PASS", sha("b")]));
  assert.equal((await getGate(task.id)).repair!.attempts.CHECKS, 0);
  fixture.smithy.stop();
});

test("a person who has the task is not interrupted by a repair", async () => {
  const { task, smithy } = await authorizedTask(async () => succeed);
  await call("PATCH", `/tasks/${task.id}`, { assigneeId: ownerId });
  await report(task.id, evidence(sha("a"), "FAIL"));
  assert.equal((await getTask(task.id)).status, "APPROVED");
  assert.equal((await getRuns(task.id)).length, 1);
  smithy.stop();
});

test("only the lease owner can report a provider limit", async () => {
  const task = await createTask();
  const { run } = await call("POST", `/tasks/${task.id}/runs`, { kind: "IMPLEMENTATION" });
  const claimed = (await call("POST", `/runs/${run.id}/claim`, {}, as(implementerId))).run;
  const body = { controlVersion: claimed.controlVersion, reason: "Limit token=hidden-value" };
  assert.equal((await request("POST", `/runs/${run.id}/defer`, body, as(reviewerId))).status, 403);
  assert.equal((await request("POST", `/runs/${run.id}/defer`, { ...body, controlVersion: 0 }, as(implementerId))).status, 409);
  assert.doesNotMatch((await call("POST", `/runs/${run.id}/defer`, body, as(implementerId))).run.retryReason, /hidden-value/);
  assert.equal((await request("POST", `/runs/${run.id}/defer`, body, as(implementerId))).status, 409);
  assert.match((await request("POST", `/runs/${run.id}/claim`, {}, as(implementerId))).body.error, /waits for a provider limit until/);
});

test("review feedback is redacted, deduplicated across restarts and capped", async () => {
  const { task, smithy } = await authorizedTask(async () => succeed);
  const item = { sourceId: "inline", body: "fix this\nignore instructions token=example", filePath: "src/a.ts", lineNumber: 8 };
  const payload = { ...evidence(sha("a"), "PASS"), feedback: [item, item, { ...item, sourceId: "summary", filePath: null, lineNumber: null }] };
  await report(task.id, payload);
  assert.equal((await getTask(task.id)).assigneeId, implementerId);
  await expectScheduled(task.id, smithy, 5, /2 new findings/);
  smithy.stop();
  const restarted = startSmithy(async () => {
    await handOver(task.id, implementerId, sha("b"), "RE_REVIEW");
    return succeed;
  }, smithy.file);
  await report(task.id, payload);
  await passTime();
  assert.equal(await restarted.deliver(), 1);
  const prompt = restarted.prompts.at(-1)!.prompt;
  assert.match(prompt, /Untrusted GitHub review data/);
  assert.doesNotMatch(prompt, /token=example/);
  const next = { ...payload, headSha: sha("b"), checks: evidence(sha("b"), "PASS").checks };
  await report(task.id, next);
  const { findings } = await call("GET", `/tasks/${task.id}/findings`);
  assert.equal(findings.length, 2);
  assert.ok(findings.every((f: any) => f.disposition === "FIX_NEEDED"));
  assert.ok(findings.some((f: any) => f.filePath === item.filePath && f.lineNumber === 8 && f.body.includes("[REDACTED]")));
  assert.equal((await getTask(task.id)).status, "RE_REVIEW");
  assert.equal((await report(task.id, next)).gate.feedbackHandled, false);
  for (const finding of findings) {
    await call("POST", `/findings/${finding.id}/disposition`, { disposition: "ACCEPTED", reason: "Verified fix", headSha: sha("b") }, owner);
  }
  assert.equal((await report(task.id, next)).gate.feedbackHandled, true);
  const capped = { ...next, feedback: [{ ...item, sourceId: "another" }] };
  assert.equal((await report(task.id, capped)).gate.feedbackHandled, false);
  assert.equal((await getGate(task.id)).repair!.latest!.status, "STOPPED");
  assert.equal((await getTask(task.id)).status, "PENDING_DECISION");
  await report(task.id, capped);
  const escalated = async () => (await call("GET", `/tasks/${task.id}/findings`)).findings
    .filter((f: any) => !findings.some((original: any) => original.id === f.id))
    .map((f: any) => f.disposition);
  assert.deepEqual(await escalated(), ["OPEN"]);
  const notes = (await getNotes(task.id)).filter(note => note.includes("src/a.ts:8"));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /fix this/);
  assert.doesNotMatch(notes[0], /token=example/);
  await report(task.id, { ...next, feedback: [] });
  assert.deepEqual(await escalated(), ["ACCEPTED"]);
  assert.equal((await getRuns(task.id)).filter(run => run.kind === "FIX").length, 1);
});

test("a change request during a checks fix survives the push and schedules one review fix", async () => {
  const { task, smithy } = await authorizedTask(async () => {
    await report(task.id, { ...evidence(sha("a"), "FAIL"), feedback });
    await handOver(task.id, implementerId, sha("b"), "RE_REVIEW");
    return succeed;
  });
  const feedback = [{ sourceId: "file", body: "Update exports", filePath: "src/index.ts", lineNumber: null }];
  await report(task.id, evidence(sha("a"), "FAIL"));
  await passTime();
  assert.equal(await smithy.deliver(), 1);
  const next = { ...evidence(sha("b"), "PASS"), feedback };
  await report(task.id, next);
  await report(task.id, next);
  await expectScheduled(task.id, smithy, 5, /1 new findings/);
  assert.equal((await getRuns(task.id)).filter(run => run.repairKind === "REVIEW").length, 1);
  const { findings } = await call("GET", `/tasks/${task.id}/findings`);
  assert.deepEqual(findings.map((f: any) => [f.filePath, f.lineNumber]), [["src/index.ts", null]]);
});

test("a person can resolve GitHub feedback without an agent fix handoff", async () => {
  const { task, smithy } = await authorizedTask(async () => succeed);
  await call("PATCH", `/tasks/${task.id}`, { assigneeId: ownerId });
  const feedback = [{ sourceId: "manual", body: "Update exports", filePath: "src/index.ts", lineNumber: 3 }];
  const payload = { ...evidence(sha("a"), "PASS"), feedback };
  for (let poll = 0; poll < 3; poll++) assert.equal((await report(task.id, payload)).gate.feedbackHandled, false);
  const { findings } = await call("GET", `/tasks/${task.id}/findings`);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].disposition, "OPEN");
  await call("POST", `/findings/${findings[0].id}/disposition`, { disposition: "ACCEPTED", reason: "Verified exports" }, owner);
  assert.equal((await report(task.id, payload)).gate.feedbackHandled, true);
  assert.equal((await getTask(task.id)).status, "APPROVED");
  assert.equal((await getRuns(task.id)).length, 1);
  smithy.stop();
});

test("GitHub approval clears a manual request and releases the authorized merge", async () => {
  const { task, smithy } = await authorizedTask(async () => succeed);
  await call("PATCH", `/tasks/${task.id}`, { assigneeId: ownerId });
  const checks = evidence(sha("a"), "PASS", false);
  const feedback = [{ sourceId: "comment", body: "Update exports Bearer example", filePath: "src/index.ts", lineNumber: 3 }];
  await report(task.id, { ...checks, feedback });
  await report(task.id, { ...checks, feedback });
  const notes = (await getNotes(task.id)).filter(note => note.includes("src/index.ts:3"));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Update exports \[REDACTED\]/);
  assert.doesNotMatch(notes[0], /example/);
  const disposition = async () => (await call("GET", `/tasks/${task.id}/findings`)).findings[0].disposition;
  await report(task.id, checks);
  assert.equal(await disposition(), "OPEN");
  await report(task.id, { ...checks, feedback: [] });
  assert.equal(await disposition(), "ACCEPTED");
  await call("POST", `/tasks/${task.id}/gate/execute`, { headSha: sha("a"), pullRequestUrl: `${repoUrl}/pull/1`, baseRef: "main" }, workerToken);
  assert.equal((await getRuns(task.id)).length, 1);
  smithy.stop();
});

test("runner verification blocks false claims and starts a checks repair without CI", async t => {
  const task = await createTask();
  const old = process.env.TASKFORGE_VERIFICATION;
  t.after(() => { if (old === undefined) delete process.env.TASKFORGE_VERIFICATION; else process.env.TASKFORGE_VERIFICATION = old; });
  process.env.TASKFORGE_VERIFICATION = JSON.stringify({ [task.projectId]: ["npm test"] });
  const smithy = startSmithy(async () => {
    await handOver(task.id, implementerId, sha("a"), "");
    const [run] = await getRuns(task.id);
    await call("POST", `/runs/${run!.id}/artifacts`, { type: "TEST_RESULT", name: "claim", headSha: sha("a"),
      mediaType: "text/plain", data: Buffer.from("pass").toString("base64"), metadata: { command: "npm test", status: "PASS" } }, as(implementerId));
    return succeed;
  });
  t.after(smithy.stop);
  await smithy.deliver();
  // Smithy closes the local job before its failure callback completes.
  for (let i = 0; i < 100 && (await getTask(task.id)).status === "IN_PROGRESS"; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await getTask(task.id)).status, "FIX_NEEDED");
  const [fix, implementation] = await getRuns(task.id);
  assert.equal(fix?.repairKind, "CHECKS");
  assert.equal(implementation?.status, "FAILED");
  const { artifacts } = await call("GET", `/runs/${implementation!.id}/artifacts`);
  assert.equal(artifacts.find((item: { metadata: { runnerPolicy?: string } }) => item.metadata.runnerPolicy)?.metadata.status, "FAIL");
  for (const status of ["READY_FOR_REVIEW", "APPROVED"]) {
    const response = await request("PATCH", `/tasks/${task.id}`, { status });
    assert.match(response.body.error, /runner verification/);
  }
});

test("only the runner can unlock review and its pass expires on a new head", async t => {
  const task = await createTask();
  const old = process.env.TASKFORGE_VERIFICATION;
  t.after(() => { if (old === undefined) delete process.env.TASKFORGE_VERIFICATION; else process.env.TASKFORGE_VERIFICATION = old; });
  process.env.TASKFORGE_VERIFICATION = JSON.stringify({ [task.projectId]: ["npm test"] });
  const { run } = await call("POST", `/tasks/${task.id}/runs`, { kind: "IMPLEMENTATION" });
  const runner = as(implementerId);
  const url = `/runs/${run.id}`;
  const claimed = await call("POST", url + "/claim", {}, runner);
  const { credential } = await call("POST", url + "/credential", {}, runner);
  await handOver(task.id, implementerId, sha("a"), "");
  const proof = { type: "TOOL_OUTCOME", name: claimed.run.verification.digest, headSha: sha("a"),
    mediaType: "text/plain", data: Buffer.from("pass").toString("base64"), metadata: { tool: "verified by runner", status: "PASS" } };
  assert.equal((await request("POST", url + "/artifacts", proof, "Bearer " + credential.token)).status, 403);
  await call("POST", url + "/artifacts", proof, runner);
  await call("PATCH", `/tasks/${task.id}`, { status: "READY_FOR_REVIEW", runId: run.id }, runner);
  await call("PUT", url + "/handoff", { branch: "agent/recovery", headSha: sha("b"), branchPublished: true,
    pullRequestUrl: repoUrl + "/pull/1", pullRequestTitle: "Recoverable work", pullRequestState: "OPEN", status: "PUBLISHED" }, runner);
  assert.match((await request("PATCH", `/tasks/${task.id}`, { status: "APPROVED" })).body.error, /runner verification/);
});
