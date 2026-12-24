import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentUsageTotals } from "@taskforge/contracts";
import { ApiClient } from "../../smithy/src/api.js";
import { HEADLESS_PROVIDER_COMMANDS } from "../../smithy/src/config.js";
import { SmithyRunner } from "../../smithy/src/runner.js";
import { sign } from "../../smithy/src/security.js";
import { MemoryJobStore } from "../../smithy/src/store.js";

const testDir = mkdtempSync(join(tmpdir(), "taskforge-usage-"));
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_DRIVER = "mysql";
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
} else {
  process.env.DATABASE_DRIVER = "sqlite";
  process.env.DATABASE_PATH = join(testDir, "test.db");
}
process.env.ATTACHMENTS_PATH = join(testDir, "attachments");
process.env.JWT_SECRET = "test-secret-at-least-long-enough";
process.env.TEST = "1";
process.env.SENSITIVE_RATE_LIMIT = "10000";

const { db } = await import("../src/db/database.js");
const { buildApp } = await import("../src/app.js");
const { createJwt } = await import("../src/lib/auth.js");
const app = await buildApp();
const suffix = randomUUID().slice(0, 4).toUpperCase();
const [adminId, memberId, agentId] = [randomUUID(), randomUUID(), randomUUID()];
const admin = { authorization: `Bearer ${createJwt({ id: adminId, kind: "HUMAN", role: "ADMIN" })}` };
const member = { authorization: `Bearer ${createJwt({ id: memberId, kind: "HUMAN", role: "MEMBER" })}` };
const agentJwt = createJwt({ id: agentId, kind: "AGENT", role: "MEMBER" });
let sequence = 0;

async function call(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, headers = admin) {
  const response = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  return { status: response.statusCode, body: response.body ? response.json() : {} };
}

before(async () => {
  await app.ready();
  for (const [id, kind, role] of [[adminId, "HUMAN", "ADMIN"], [memberId, "HUMAN", "MEMBER"], [agentId, "AGENT", "MEMBER"]])
    await db.prepare("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, `${id}@example.com`, `Usage ${kind}`, kind, role, new Date().toISOString());
});
after(async () => { await app.close(); await db.close?.(); rmSync(testDir, { recursive: true, force: true }); });

async function createProject() {
  const key = `U${suffix}${String.fromCharCode(65 + sequence++)}`;
  const project = (await call("POST", "/api/projects", { key, name: `Usage ${key}`, description: "", color: "#6554C0" })).body.project as { id: string };
  for (const userId of [memberId, agentId]) assert.equal((await call("POST", `/api/projects/${project.id}/members`, { userId, role: "MEMBER" })).status, 204);
  return { id: project.id, key };
}
async function createTask(project: { id: string }) {
  const created = await call("POST", `/api/projects/${project.id}/tasks`, { title: "Tracked work", status: "TODO", assigneeId: agentId });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.task as { id: string; number: number };
}
async function report(project: { id: string }) {
  return (await call("GET", `/api/projects/${project.id}/agent-usage`)).body.usage.total as AgentUsageTotals;
}

/** Deliver a signed assignment to Smithy and let it talk to the real API; only the provider process is replaced. */
async function runSmithy(project: { key: string }, label: "claude" | "codex" | "cursor", stdout: string) {
  const task = await createTask(project as { id: string; key: string });
  const fetchApi: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const response = await app.inject({ method: (init.method ?? "GET") as "GET", url: url.pathname + url.search, headers: Object.fromEntries(new Headers(init.headers)), ...(init.body == null ? {} : { payload: String(init.body) }) });
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode });
  };
  const provider = { cmd: HEADLESS_PROVIDER_COMMANDS[label]!, repo: testDir, webhookSecret: randomUUID(), apiToken: agentJwt };
  const store = new MemoryJobStore();
  const runner = new SmithyRunner({ [label]: provider }, () => new ApiClient("http://taskforge.test", agentJwt, fetchApi, async () => {}), async () => ({ code: 0, stdout, stderr: "" }), Date.now, store);
  const event = { id: randomUUID(), event: "task.assigned", task: { id: task.id, number: task.number, projectKey: project.key } };
  const body = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  assert.equal((await runner.handle(label, { "x-taskforge-signature": `t=${timestamp},v1=${sign(provider.webhookSecret, timestamp, body)}` }, body)).status, 202);
  const job = store.accept(event.id, label, task.id, body).job;
  for (let attempt = 0; attempt < 500 && ["PENDING", "RUNNING"].includes(job.status); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const run = (await call("GET", `/api/tasks/${task.id}/runs`)).body.runs[0] as { id: string; status: string; controlState: string } | undefined;
  return { task, job, run };
}

const outputs = {
  claude: JSON.stringify({ type: "result", result: "Done", total_cost_usd: 0.25, modelUsage: { model: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 880, cacheCreationInputTokens: 0, costUSD: 0.25 } } }),
  codex: JSON.stringify({ type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 800, output_tokens: 100 } }),
  cursor: JSON.stringify({ type: "result", result: "Done", usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 850, cacheWriteTokens: 0 } }),
};

test("default provider output is recorded, and unreported cost is not a zero", async () => {
  for (const [label, cost, costEvents] of [["claude", 250_000, 1], ["codex", 0, 0], ["cursor", 0, 0]] as const) {
    const project = await createProject();
    const { job } = await runSmithy(project, label, outputs[label]);
    assert.equal(job.status, "SUCCEEDED", label);
    const total = await report(project);
    assert.deepEqual([total.totalTokens, total.tokenEvents, total.costMicros, total.costEvents, total.eventCount], [1000, 1, cost, costEvents, 1], label);
  }
});

test("a provider that reports nothing is recorded as unavailable usage with its runtime", async () => {
  const project = await createProject();
  const { job } = await runSmithy(project, "claude", "plain text answer");
  assert.equal(job.status, "SUCCEEDED");
  const total = await report(project);
  assert.deepEqual([total.eventCount, total.tokenEvents, total.costEvents, total.toolCallEvents], [1, 0, 0, 0]);
});

test("recorded usage triggers WARN, PAUSE, and BLOCK budgets", async () => {
  for (const action of ["WARN", "PAUSE", "BLOCK"] as const) {
    const project = await createProject();
    assert.equal((await call("PUT", `/api/projects/${project.id}/agent-budgets/PROJECT/${project.id}`, { action, limits: { totalTokens: 1000 } })).status, 200);
    const { task, run } = await runSmithy(project, "codex", outputs.codex);
    assert.equal(run?.controlState, action === "PAUSE" ? "PAUSED" : "ACTIVE", action);
    if (action !== "PAUSE") assert.equal(run?.status, "SUCCEEDED", action);
    const recorded = await db.prepare("SELECT action FROM activity WHERE project_id = ? AND action LIKE 'agent_usage.budget_%' AND action <> 'agent_usage.budget_configured'").all(project.id);
    assert.deepEqual(recorded.map((row) => row.action), [`agent_usage.budget_${action.toLowerCase()}`]);
    const next = await createTask(project);
    const started = await call("POST", `/api/tasks/${next.id}/runs`, { kind: "IMPLEMENTATION" });
    assert.equal(started.status, action === "WARN" ? 201 : 400, `${action} ${task.number}: ${JSON.stringify(started.body)}`);
  }
});

test("usage below the limit does not trigger a budget", async () => {
  const project = await createProject();
  await call("PUT", `/api/projects/${project.id}/agent-budgets/PROJECT/${project.id}`, { action: "BLOCK", limits: { totalTokens: 1001 } });
  await runSmithy(project, "codex", outputs.codex);
  const next = await createTask(project);
  assert.equal((await call("POST", `/api/tasks/${next.id}/runs`, { kind: "IMPLEMENTATION" })).status, 201);
});

test("an all-zero report from an older Smithy counts as unavailable, and an explicit zero cost is kept", async () => {
  const project = await createProject();
  const record = async (metrics: object) => {
    const task = await createTask(project);
    const agent = { authorization: `Bearer ${agentJwt}` };
    const run = (await call("POST", `/api/tasks/${task.id}/runs`, { kind: "IMPLEMENTATION" })).body.run as { id: string };
    assert.equal((await call("POST", `/api/runs/${run.id}/claim`, { leaseMs: 60_000 }, agent)).status, 200);
    const payload = { eventId: "attempt", provider: "custom", model: "unspecified", runtimeMs: 10, ...metrics };
    assert.equal((await call("POST", `/api/runs/${run.id}/usage`, payload, agent)).status, 201);
    assert.equal((await call("POST", `/api/runs/${run.id}/usage`, payload, agent)).status, 200, "a repeated report is not charged again");
  };
  await record({ inputTokens: 0, outputTokens: 0, costMicros: 0, toolCalls: 0 });
  let total = await report(project);
  assert.deepEqual([total.eventCount, total.tokenEvents, total.costEvents, total.toolCallEvents], [1, 0, 0, 0]);
  await record({ inputTokens: 5, outputTokens: 1, costMicros: 0 });
  total = await report(project);
  assert.deepEqual([total.eventCount, total.totalTokens, total.tokenEvents, total.costEvents, total.toolCallEvents], [2, 6, 1, 1, 0]);
});

test("members can see budgets but only owners and administrators can change them", async () => {
  const project = await createProject();
  const url = `/api/projects/${project.id}/agent-budgets`;
  assert.equal((await call("PUT", `${url}/PROJECT/${project.id}`, { action: "WARN", limits: { costMicros: 1 } })).status, 200);
  assert.equal((await call("GET", url, undefined, member)).body.budgets.length, 1);
  assert.equal((await call("PUT", `${url}/PROJECT/${project.id}`, { action: "BLOCK", limits: { costMicros: 1 } }, member)).status, 403);
  assert.equal((await call("DELETE", `${url}/PROJECT/${project.id}`, undefined, member)).status, 403);
  assert.equal((await call("DELETE", `${url}/PROJECT/${project.id}`)).status, 204);
});
