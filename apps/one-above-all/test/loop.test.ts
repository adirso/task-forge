import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig as loadSmithyConfig } from "../../smithy/src/config.js";
import { createSmithyServer } from "../../smithy/src/server.js";
import { TaskForgeApi } from "../src/api.js";
import { START_TIMEOUT_MS } from "../src/decide.js";
import { Manager } from "../src/worker.js";

// The real API, Smithy, and One Above All over HTTP. Only the AI provider is fake.
const directory = mkdtempSync(path.join(tmpdir(), "one-above-all-loop-"));
const repo = path.join(directory, "repo");
const provider = fileURLToPath(new URL("../../smithy/test/fixtures/fake-provider.mjs", import.meta.url));
const listen = (server: Server, port = 0) => new Promise<number>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)); });
const close = (server: Server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });

// The API reads its settings on import, so Smithy's port must be known first.
const placeholder = createServer();
const smithyPort = await listen(placeholder);
await close(placeholder);
Object.assign(process.env, {
  TEST: "1", DATABASE_DRIVER: "sqlite", DATABASE_PATH: path.join(directory, "api.db"), ATTACHMENTS_PATH: path.join(directory, "attachments"),
  JWT_SECRET: "test-secret-at-least-long-enough", TOKEN_ENCRYPTION_KEY: "test-secret-at-least-long-enough",
  WEBHOOK_ALLOWED_ORIGINS: `http://127.0.0.1:${smithyPort}`, SENSITIVE_RATE_LIMIT: "1000",
});
const { db } = await import("../../api/src/db/database.js");
const { buildApp } = await import("../../api/src/app.js");
const { createJwt } = await import("../../api/src/lib/auth.js");
const app = await buildApp({ startWebhookDispatcher: true });

type Run = { id: string; kind: string; status: string; executedById: string | null; completedAt: string; createdAt: string };
let smithy: Server | null = null;
let startSmithy: () => Promise<void>;
let owner = "";
let project: { id: string; key: string };
let activePhaseId = "";
let implementer = "";
let reviewer = "";
let manager: Manager;
/** Moves the service's clock forward, so long waits can be tested. */
let clockOffset = 0;

async function call(token: string, method: string, route: string, body?: object, headers: Record<string, string> = {}) {
  const response = await app.inject({ method: method as "GET", url: `/api${route}`, headers: { authorization: `Bearer ${token}`, ...headers }, ...(body ? { payload: body } : {}) });
  assert.ok(response.statusCode < 300, `${method} ${route}: ${response.statusCode} ${response.body}`);
  return response.body ? response.json() : null;
}

before(async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  git("init", "-q", "--bare", "origin.git");
  git("init", "-q", "-b", "main", "repo");
  for (const args of [["config", "user.email", "agent@example.test"], ["config", "user.name", "Fake Agent"], ["config", "commit.gpgsign", "false"], ["commit", "-q", "--allow-empty", "-m", "start"], ["remote", "add", "origin", path.join(directory, "origin.git")], ["push", "-q", "origin", "main"]]) git("-C", "repo", ...args);

  const apiUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const person = async (name: string, kind: string, role: string) => {
    const id = randomUUID();
    await db.prepare("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, `${id}@example.com`, name, kind, role, new Date().toISOString());
    return id;
  };
  const jwt = async (id: string, name: string, role: "ADMIN" | "MEMBER") => createJwt({ id, email: `${id}@example.com`, name, kind: "HUMAN", role } as Parameters<typeof createJwt>[0]);
  const admin = await jwt(await person("Admin", "HUMAN", "ADMIN"), "Admin", "ADMIN");
  owner = await jwt(await person("Owner", "HUMAN", "MEMBER"), "Owner", "MEMBER");
  implementer = await person("Implementer", "AGENT", "MEMBER");
  reviewer = await person("Reviewer", "AGENT", "MEMBER");
  const boss = await person("One Above All", "AGENT", "MEMBER");

  project = (await call(owner, "POST", "/projects", { key: "LOOP", name: "Loop", description: "Full loop", color: "#0052CC" })).project;
  const providers: Record<string, object> = {};
  for (const [label, id] of [["implementer", implementer], ["reviewer", reviewer], ["", boss]] as const) {
    await call(owner, "POST", `/projects/${project.id}/members`, { userId: id, role: "MEMBER" });
    if (!label) continue;
    await call(admin, "PATCH", `/users/${id}/webhook`, { webhookUrl: `http://127.0.0.1:${smithyPort}/agents/${label}` });
    const { webhookSecret } = await call(admin, "POST", `/users/${id}/webhook-secret/rotate`);
    const { token } = await call(admin, "POST", `/users/${id}/tokens`, { name: "Smithy" });
    providers[label] = { cmd: `${process.execPath} ${provider} --mode=agent {prompt}`, repo, webhookSecret, apiToken: token };
  }
  await call(owner, "PATCH", `/projects/${project.id}`, {
    availableStatuses: ["BACKLOG", "TODO", "IN_PROGRESS", "READY_FOR_REVIEW", "IN_REVIEW", "FIX_NEEDED", "FIX_IN_PROGRESS", "RE_REVIEW", "APPROVED", "DONE"],
    agentWorkflow: { implementationQueue: "TODO", implementationStart: "IN_PROGRESS", reviewHandoff: "READY_FOR_REVIEW", reviewStart: "IN_REVIEW", approved: "APPROVED", fixNeeded: "FIX_NEEDED", fixStart: "FIX_IN_PROGRESS", reReview: "RE_REVIEW" },
    reviewPolicy: { requireIndependentReview: true, requiredReviewerCount: 1, allowedReviewerAgentIds: [] },
    managementPolicy: { managerAgentId: boss, implementerAgentId: implementer, reviewerAgentId: reviewer, maxActiveTasks: 1 },
  });
  activePhaseId = (await call(owner, "GET", `/projects/${project.id}/phases`)).phases.find((phase: { isActive: boolean }) => phase.isActive).id;

  const smithyConfig = loadSmithyConfig({ SMITHY_PORT: String(smithyPort), SMITHY_DB_PATH: path.join(directory, "smithy.db"), TASKFORGE_API_URL: apiUrl, SMITHY_PROVIDERS: JSON.stringify(providers), SMITHY_SANDBOX_POLICY: JSON.stringify({ mode: "disabled" }) });
  startSmithy = async () => { smithy = createSmithyServer(smithyConfig); await listen(smithy, smithyPort); };
  await startSmithy();

  const { token } = await call(admin, "POST", `/users/${boss}/tokens`, { name: "Manager", permissions: ["task:orchestrate"] });
  const api = new TaskForgeApi(apiUrl, token);
  const readSnapshot = api.snapshot.bind(api);
  api.snapshot = async (id) => { const snapshot = await readSnapshot(id); return { ...snapshot, serverTime: new Date(Date.parse(snapshot.serverTime) + clockOffset).toISOString() }; };
  manager = new Manager(api, () => undefined);
});

after(async () => {
  if (smithy) await close(smithy);
  await app.close();
  await db.close();
  rmSync(directory, { recursive: true, force: true });
});

const createTask = async (title: string, phaseId: string | null = activePhaseId) => (await call(owner, "POST", `/projects/${project.id}/tasks`, { title, status: "BACKLOG", phaseId })).task.id as string;
const getTask = async (id: string) => (await call(owner, "GET", `/tasks/${id}`)).task as { status: string; assigneeId: string | null };
const getRuns = async (id: string) => ((await call(owner, "GET", `/tasks/${id}/runs`)).runs as Run[]).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
const inboxItem = async (taskId: string) => (await call(owner, "GET", "/inbox")).items.find((item: { taskId: string }) => item.taskId === taskId);

/** Let the service work until the condition holds. */
async function until<T>(what: string, check: () => Promise<T>, taskId: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    assert.equal(await manager.runCycle(), true);
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const notes = (await call(owner, "GET", `/tasks/${taskId}/updates`)).updates.map((update: { body: string }) => update.body);
  assert.fail(`Timed out waiting for ${what}: ${JSON.stringify({ task: (await getTask(taskId)).status, notes })}`);
}
const approved = (id: string) => until("approval", async () => (await getTask(id)).status === "APPROVED" && (await getRuns(id)).every((run) => !["PENDING", "RUNNING"].includes(run.status)), id);

test("a Backlog task reaches Approved with a fix round, without anyone assigning it", async () => {
  const later = (await call(owner, "POST", `/projects/${project.id}/phases`, { number: 2, name: "Later", goal: "Work for later" })).phase.id;
  const untouched = [await createTask("In a later phase", later), await createTask("Without a phase", null)];
  const id = await createTask("Add the feature");
  await approved(id);

  const runs = await getRuns(id);
  assert.deepEqual(runs.map((run) => [run.kind, run.status, run.executedById]), [
    ["IMPLEMENTATION", "SUCCEEDED", implementer], ["REVIEW", "SUCCEEDED", reviewer], ["FIX", "SUCCEEDED", implementer], ["RE_REVIEW", "SUCCEEDED", reviewer],
  ]);
  for (let index = 1; index < runs.length; index += 1) assert.ok(runs[index]!.createdAt >= runs[index - 1]!.completedAt, `${runs[index]!.kind} started before the previous run ended`);
  assert.equal(await inboxItem(id).then((item) => item?.type), "MERGE_DECISION", "merging stays with people");
  for (const other of untouched) { const task = await getTask(other); assert.deepEqual([task.status, task.assigneeId], ["BACKLOG", null]); }
});

test("a task out of agent runs asks the owner and continues after more are allowed", async () => {
  const id = await createTask("Needs many runs");
  // Four of the six runs are already used, so implementation and review reach the limit.
  for (let index = 0; index < 4; index += 1) {
    const { run } = await call(owner, "POST", `/tasks/${id}/runs`, { kind: "IMPLEMENTATION" });
    await call(owner, "POST", `/runs/${run.id}/interventions`, { action: "CANCEL", controlVersion: run.controlVersion }, { "idempotency-key": run.id });
  }
  const item = await until("the request for more runs", async () => { const found = await inboxItem(id); return found?.type === "RUN_LIMIT_REQUEST" ? found : null; }, id);
  assert.deepEqual([item.runLimitRequest.runCount, item.runLimitRequest.runLimit, item.runLimitRequest.nextKind], [6, 6, "FIX"]);
  assert.match(item.runLimitRequest.findings.join(), /Missing case/);
  assert.equal((await getRuns(id)).length, 6);
  assert.equal((await getTask(id)).status, "FIX_NEEDED");

  await call(owner, "POST", `/tasks/${id}/management/run-limit`, { holdId: item.runLimitRequest.holdId, approve: true, additionalRuns: 2 });
  await approved(id);
  assert.deepEqual((await getRuns(id)).slice(-2).map((run) => [run.kind, run.status]), [["FIX", "SUCCEEDED"], ["RE_REVIEW", "SUCCEEDED"]]);
});

test("a task whose runner is down reaches the inbox and continues once the owner lets it", async () => {
  await close(smithy!);
  smithy = null;
  const id = await createTask("Runner is down");
  await until("the hand-over", async () => (await getTask(id)).status === "TODO", id);
  assert.equal(await inboxItem(id), undefined);

  clockOffset = START_TIMEOUT_MS;
  const item = await until("the alert", () => inboxItem(id), id);
  clockOffset = 0;
  assert.equal(item.type, "TASK_STUCK");
  assert.match(item.detail, /did not start within 10 minutes\. Check that its runner is running/);

  await startSmithy();
  await call(owner, "DELETE", `/tasks/${id}/management/hold`);
  await approved(id);
  assert.deepEqual((await getRuns(id)).map((run) => run.kind), ["IMPLEMENTATION", "REVIEW", "FIX", "RE_REVIEW"], "the work was done once");
});
