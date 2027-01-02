import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { TOKEN_SCOPES, type TokenScope } from "@taskforge/contracts";
import { useIsolatedDatabase } from "./support/isolated-database.js";

const testDir = mkdtempSync(path.join(tmpdir(), "taskforge-token-permissions-"));
const dropDatabase = await useIsolatedDatabase(testDir);
process.env.ATTACHMENTS_PATH = path.join(testDir, "attachments");
process.env.JWT_SECRET = "test-secret-at-least-long-enough";
process.env.TEST = "1";
process.env.SENSITIVE_RATE_LIMIT = "10000";

const { db } = await import("../src/db/database.js");
const { buildApp } = await import("../src/app.js");
const { createJwt } = await import("../src/lib/auth.js");
const { WRITE_PERMISSIONS } = await import("../src/lib/token-access.js");
const app = await buildApp();
// Stands in for an endpoint someone adds without choosing a permission for it.
app.post("/api/test-unmapped", { preHandler: app.authenticate }, async () => ({ ok: true }));

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
const ownerId = randomUUID();
const agentId = randomUUID();
const jwt = createJwt({ id: ownerId, kind: "HUMAN", role: "ADMIN" });
let projectId = "";
let taskId = "";

const call = (token: string, method: Method, url: string, payload?: object) => app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
const ok = async (token: string, method: Method, url: string, payload?: object) => {
  const response = await call(token, method, url, payload);
  assert.ok(response.statusCode < 300, `${method} ${url} returned ${response.statusCode}: ${response.body}`);
  return response.body ? response.json() : {};
};
const issue = async (userId: string, permissions: TokenScope[] | null) => (await ok(jwt, "POST", `/users/${userId}/tokens`, { name: "Test token", permissions })).token as string;

/** Every documented write endpoint, as "METHOD /path/:param". */
function writeEndpoints() {
  const { paths } = (app as unknown as { swagger(): { paths: Record<string, Record<string, unknown>> } }).swagger();
  const open = new Set(["/api/auth/login", "/api/auth/links/check", "/api/auth/links/accept", "/api/test-unmapped"]);
  const endpoints = Object.entries(paths)
    .filter(([route]) => route.startsWith("/api/") && !open.has(route))
    .flatMap(([route, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${route.replace(/\{([^}]+)\}/g, ":$1").replace(/\/$/, "")}`))
    .filter((endpoint) => !/^(GET|HEAD|OPTIONS) /.test(endpoint));
  return [...new Set(endpoints)].sort();
}

before(async () => {
  await app.ready();
  const insert = "INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)";
  await db.prepare(insert).run(ownerId, `${ownerId}@example.com`, "Owner", "HUMAN", "ADMIN", new Date().toISOString());
  await db.prepare(insert).run(agentId, `${agentId}@example.com`, "Agent", "AGENT", "MEMBER", new Date().toISOString());
  projectId = (await ok(jwt, "POST", "/projects", { key: "PERM", name: "Permissions", description: "" })).project.id;
  await ok(jwt, "POST", `/projects/${projectId}/members`, { userId: agentId });
  taskId = (await ok(jwt, "POST", `/projects/${projectId}/tasks`, { title: "Work", assigneeId: agentId })).task.id;
});

after(async () => {
  await app.close();
  await db.close();
  await dropDatabase();
  rmSync(testDir, { recursive: true, force: true });
});

test("a token with only task:read is refused on every write endpoint", async () => {
  // An administrator's token, so that only the permission list can be what refuses it.
  for (const token of [await issue(agentId, ["task:read"]), await issue(ownerId, ["task:read"])]) {
    const endpoints = writeEndpoints();
    assert.ok(endpoints.length > 60, `expected the whole API, found ${endpoints.length}`);
    for (const endpoint of endpoints) {
      const [method, route] = endpoint.split(" ") as [Method, string];
      const url = route.replace("/api", "").replace(":projectId", projectId).replace(/:[A-Za-z]+/g, taskId);
      const response = await call(token, method, url, {});
      assert.equal(response.statusCode, 403, `${endpoint} returned ${response.statusCode}: ${response.body}`);
      assert.match(response.json().error, /^This token /, endpoint);
    }
    assert.equal((await call(token, "GET", `/tasks/${taskId}`)).statusCode, 200);
  }
});

test("every write endpoint has an entry, and no entry is left over", () => {
  assert.deepEqual(Object.keys(WRITE_PERMISSIONS).sort(), writeEndpoints());
});

test("the API guide documents every permission and write endpoint", () => {
  const guide = readFileSync(new URL("../../../docs/API.md", import.meta.url), "utf8");
  const section = guide.split("## Token permissions")[1]?.split("\n## ")[0] ?? "";
  for (const scope of TOKEN_SCOPES) assert.ok(section.includes(`\`${scope}\``), `${scope} is not documented`);
  for (const endpoint of Object.keys(WRITE_PERMISSIONS)) assert.ok(section.includes(`\`${endpoint.replace(" /api", " ")}\``), `${endpoint} is not documented`);
});

test("an endpoint without an entry is refused for limited tokens only", async () => {
  assert.equal((await call(await issue(agentId, [...TOKEN_SCOPES]), "POST", "/test-unmapped")).statusCode, 403);
  assert.equal((await call(await issue(agentId, null), "POST", "/test-unmapped")).statusCode, 200);
  assert.equal((await call(jwt, "POST", "/test-unmapped")).statusCode, 200);
});

test("a permission allows its own area and nothing else", async () => {
  const phases = await issue(ownerId, ["phase:manage"]);
  await ok(phases, "POST", `/projects/${projectId}/phases`, { number: 2, goal: "Second phase" });
  const refused = await call(phases, "POST", "/projects", { key: "NOPE", name: "Nope", description: "" });
  assert.equal(refused.statusCode, 403);
  assert.match(refused.json().error, /'project:manage'/);
  await ok(await issue(ownerId, ["project:manage"]), "PATCH", `/projects/${projectId}`, { name: "Renamed" });
  await ok(await issue(ownerId, ["automation:manage"]), "POST", `/projects/${projectId}/automations`, { name: "Rule", conditions: [], actions: [{ field: "priority", valueType: "static", value: "HIGH" }] });
  await ok(await issue(agentId, ["task:finding"]), "GET", `/tasks/${taskId}/findings`);
  await ok(await issue(agentId, ["task:attachment"]), "POST", `/tasks/${taskId}/attachments`, { fileName: "a.txt", mimeType: "text/plain", data: Buffer.from("x").toString("base64") });
  await ok(await issue(agentId, ["notification:manage"]), "POST", "/notifications/read-all");
  await ok(await issue(agentId, ["task:update:notes"]), "POST", `/tasks/${taskId}/updates`, { body: "Note" });
});

test("changing a task still needs the permission for each field", async () => {
  const token = await issue(agentId, ["task:update:status"]);
  await ok(token, "PATCH", `/tasks/${taskId}`, { status: "IN_PROGRESS" });
  const refused = await call(token, "PATCH", `/tasks/${taskId}`, { title: "Changed" });
  assert.equal(refused.statusCode, 403);
  assert.match(refused.json().error, /'task:update:meta'/);
});

test("a limited token cannot get more access, whatever permissions it has", async () => {
  const token = await issue(ownerId, [...TOKEN_SCOPES]);
  for (const [method, url, payload] of [
    ["POST", `/users/${ownerId}/tokens`, { name: "Broader", permissions: null }],
    ["POST", "/users/agents", { name: "Another agent" }],
    ["POST", "/people/invites", { email: "someone@example.com", name: "Someone", role: "ADMIN" }],
    ["POST", "/backup/restore", {}],
    ["POST", `/tasks/${taskId}/gate/merge`, { headSha: "a".repeat(40) }],
  ] as const) assert.equal((await call(token, method, url, payload)).statusCode, 403, `${method} ${url}`);
});

test("a run credential is issued only to a token that holds everything it allows", async () => {
  const runId = (await ok(jwt, "POST", `/tasks/${taskId}/runs`, { kind: "IMPLEMENTATION" })).run.id as string;
  const runner = await issue(agentId, ["task:run"]);
  const { run } = await ok(runner, "POST", `/runs/${runId}/claim`, { leaseMs: 60_000 });
  const refused = await call(runner, "POST", `/runs/${runId}/credential`);
  assert.equal(refused.statusCode, 403);
  assert.match(refused.json().error, /'task:update:status'/);

  const full = await issue(agentId, ["task:read", "task:run", "task:finding", "task:update:status", "task:update:notes", "task:update:branch", "task:plan", "task:artifact"]);
  const credential = (await ok(full, "POST", `/runs/${runId}/credential`)).credential.token as string;
  assert.match(credential, /^tfr_/);
  // The credential keeps its own rules: these work although it holds neither task:run nor task:finding.
  await ok(credential, "PATCH", `/tasks/${taskId}`, { status: "IN_PROGRESS", branch: "agent/work" });
  await ok(credential, "POST", `/tasks/${taskId}/updates`, { body: "Progress" });
  await ok(credential, "POST", `/tasks/${taskId}/findings`, { runId, headSha: "a".repeat(40), severity: "P3", title: "Nit", body: "Small thing" });
  await ok(credential, "PUT", `/runs/${runId}/handoff`, { branch: "agent/work", headSha: null, branchPublished: false, pullRequestUrl: null, pullRequestTitle: null, pullRequestState: null, status: "PENDING", content: {} });
  assert.equal((await call(credential, "POST", `/projects/${projectId}/phases`, { number: 9, goal: "No" })).statusCode, 403);
  await ok(runner, "POST", `/runs/${runId}/complete`, { status: "SUCCEEDED", controlVersion: run.controlVersion });
});

test("an unrestricted token keeps working across the API", async () => {
  const token = await issue(ownerId, null);
  const created = (await ok(token, "POST", "/projects", { key: "FREE", name: "Unrestricted", description: "" })).project.id;
  await ok(token, "POST", `/projects/${created}/phases`, { number: 2, goal: "Phase" });
  await ok(token, "POST", `/projects/${created}/tasks`, { title: "Task" });
  await ok(token, "POST", `/users/${agentId}/tokens`, { name: "Issued by token" });
  await ok(token, "DELETE", `/projects/${created}`);
});

test("a token whose saved permission list is damaged can only read", async () => {
  for (const damaged of ["{not json", "\"task:create\"", "{}"]) {
    const token = await issue(agentId, ["task:create"]);
    await db.prepare("UPDATE api_tokens SET permissions = ? WHERE token_prefix = ?").run(damaged, token.split("_")[1]);
    assert.equal((await call(token, "POST", `/projects/${projectId}/tasks`, { title: "No" })).statusCode, 403, damaged);
    assert.equal((await call(token, "GET", `/tasks/${taskId}`)).statusCode, 200, damaged);
    const listed = (await ok(jwt, "GET", `/users/${agentId}/tokens`)).tokens.find((item: { prefix: string }) => item.prefix === token.split("_")[1]);
    assert.deepEqual(listed.permissions, [], "the token list must not call it unrestricted");
  }
});

test("project lessons collect findings, failed checks and failed runs and require a human session", async () => {
  const project = (await ok(jwt, "POST", "/projects", { key: "LRN", name: "Lessons" })).project.id;
  const url = "/projects/" + project;
  const now = new Date().toISOString();
  for (const title of ["First", "Second"]) {
    const task = (await ok(jwt, "POST", url + "/tasks", { title })).task.id;
    await db.prepare("INSERT INTO task_findings (id, task_id, author_id, severity, title, body, disposition, created_at, updated_at) VALUES (?, ?, ?, 'P1', 'Missing guard', '', 'OPEN', ?, ?)").run(randomUUID(), task, ownerId, now, now);
    await db.prepare("INSERT INTO task_findings (id, task_id, author_id, severity, title, body, disposition, created_at, updated_at) VALUES (?, ?, ?, 'P1', 'False alarm', '', 'REJECTED', ?, ?)").run(randomUUID(), task, ownerId, now, now);
    await db.prepare("INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, kind, status, last_error, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, 'FIX', 'FAILED', 'Build timeout', ?, ?, ?)").run(randomUUID(), task, project, ownerId, now, now, now);
    await db.prepare("INSERT INTO task_gate_evidence (task_id, head_sha, required_checks, checks_json, updated_at) VALUES (?, ?, ?, ?, ?)").run(task, "a".repeat(40), "[]", JSON.stringify([{ name: "Lint", status: "FAIL" }]), now);
  }
  const { lessons } = await ok(jwt, "GET", url + "/lessons");
  assert.deepEqual(lessons.map((lesson: { text: string }) => lesson.text).sort(), ["Build timeout", "Lint", "Missing guard"]);
  const endpoint = url + "/lessons/" + lessons[0].id;
  const decision = { text: "Run checks", status: "APPROVED", taskType: null, path: null, role: null };
  assert.equal((await call(await issue(ownerId, null), "PATCH", endpoint, decision)).statusCode, 403);
  for (const path of ["src/", "apps/web/src/[id]/page.tsx"]) {
    const result = await ok(jwt, "PATCH", endpoint, { ...decision, path });
    assert.equal(result.lessons.find((item: { id: string }) => item.id === lessons[0].id).path, path.replace(/\/$/, ""));
  }
  const run = await db.prepare("SELECT id, task_id FROM agent_runs WHERE project_id = ? LIMIT 1").get(project);
  assert.ok(run);
  await db.prepare("INSERT INTO agent_context_packs (id, run_id, task_id, project_id, version, fingerprint, content, refresh_reason, created_by_id, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, 'INITIAL', ?, ?)")
    .run(randomUUID(), run.id, run.task_id, project, "b".repeat(64), JSON.stringify({ lessons: [{ id: lessons[0].id, text: decision.text }] }), ownerId, now);
  const reviewed = await ok(jwt, "PATCH", endpoint, decision);
  assert.equal(reviewed.lessons.find((item: { id: string }) => item.id === lessons[0].id).uses, 1);
  await ok(jwt, "PATCH", endpoint, { ...decision, status: "REJECTED" });
  assert.equal((await call(jwt, "PATCH", endpoint, decision)).statusCode, 404);
  assert.deepEqual((await ok(jwt, "GET", "/projects/" + projectId + "/lessons")).lessons, []);
});

test("gate saves only advance lesson failure time for new failures or new heads", async () => {
  const { createRepositories } = await import("../src/infrastructure/repositories.js");
  const { gates, lessons } = createRepositories(db);
  const project = (await ok(jwt, "POST", "/projects", { key: "GAT", name: "Gate history" })).project.id;
  const taskId = (await ok(jwt, "POST", "/projects/" + project + "/tasks", { title: "Check" })).task.id;
  async function save(head: string, day: number, status: "FAIL" | "PASS" = "FAIL") {
    const headSha = head.repeat(40);
    await gates.save({
      taskId, headSha, checks: [{ name: "Lint", status, headSha }], requiredChecks: [], requiredArtifactTypes: [],
      implementationRunId: null, implementationAgentId: null, approvals: [], approvedHeadSha: null,
      approvedById: null, approvedAt: null, mergedHeadSha: null, mergedById: null, mergedAt: null,
      updatedAt: date(day),
    });
  }
  const date = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
  const latest = async () => (await lessons.signals(project)).map(signal => signal.at).sort().at(-1);
  await save("a", 1);
  await save("a", 2);
  assert.equal(await latest(), date(1));
  await save("b", 3);
  assert.equal(await latest(), date(3));
  await save("b", 4, "PASS");
  assert.equal(await latest(), date(3));
  await save("b", 5);
  assert.equal(await latest(), date(5));
});
