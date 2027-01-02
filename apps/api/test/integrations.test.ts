import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { useIsolatedDatabase } from "./support/isolated-database.js";

const testDir = mkdtempSync(path.join(tmpdir(), "taskforge-integrations-"));
const dropDatabase = await useIsolatedDatabase(testDir);
process.env.ATTACHMENTS_PATH = path.join(testDir, "attachments");
process.env.JWT_SECRET = "test-secret-at-least-long-enough";
process.env.TEST = "1";
process.env.SENSITIVE_RATE_LIMIT = "10000";

const { db } = await import("../src/db/database.js");
const { buildApp } = await import("../src/app.js");
const { createJwt } = await import("../src/lib/auth.js");
const app = await buildApp();

const suffix = randomUUID().slice(0, 6).replace(/[^a-z0-9]/g, "x").toUpperCase();
const adminId = randomUUID();
const memberId = randomUUID();
const agentId = randomUUID();
const admin = { authorization: `Bearer ${createJwt({ id: adminId, kind: "HUMAN", role: "ADMIN" })}` };
const member = { authorization: `Bearer ${createJwt({ id: memberId, kind: "HUMAN", role: "MEMBER" })}` };
let integrationId = "";
let integration = { authorization: "" };
let projectId = "";
let hiddenProjectId = "";
let taskId = "";
let hiddenTaskId = "";

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE" | "HEAD";
const call = (method: Method, url: string, headers: Record<string, string>, payload?: Record<string, unknown>) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

before(async () => {
  await app.ready();
  const now = new Date().toISOString();
  const insert = "INSERT INTO users (id, email, name, kind, role, webhook_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
  await db.prepare(insert).run(adminId, `${adminId}@example.com`, "Admin", "HUMAN", "ADMIN", null, now);
  await db.prepare(insert).run(memberId, `${memberId}@example.com`, "Member", "HUMAN", "MEMBER", null, now);
  await db.prepare(insert).run(agentId, `${agentId}@example.com`, "Agent", "AGENT", "MEMBER", "https://hooks.example.com/private", now);

  const project = await call("POST", "/api/projects", admin, { name: `Visible ${suffix}`, key: `V${suffix}`.slice(0, 8), description: "Shared", localRepoPath: "/private/repo/path" });
  assert.equal(project.statusCode, 201, project.body);
  projectId = project.json().project.id;
  const hidden = await call("POST", "/api/projects", admin, { name: `Hidden ${suffix}`, key: `H${suffix}`.slice(0, 8), description: "Private" });
  hiddenProjectId = hidden.json().project.id;
  await call("POST", `/api/projects/${projectId}/members`, admin, { userId: agentId });
  const task = await call("POST", `/api/projects/${projectId}/tasks`, admin, { title: "Visible task", assigneeId: agentId, tags: ["shared"] });
  assert.equal(task.statusCode, 201, task.body);
  taskId = task.json().task.id;
  await call("POST", `/api/tasks/${taskId}/updates`, admin, { body: "internal-note" });
  const hiddenTask = await call("POST", `/api/projects/${hiddenProjectId}/tasks`, admin, { title: "Hidden task" });
  assert.equal(hiddenTask.statusCode, 201, hiddenTask.body);
  hiddenTaskId = hiddenTask.json().task.id;
  await call("POST", `/api/tasks/${hiddenTaskId}/updates`, admin, { body: "hidden-note" });
  const upload = await call("POST", `/api/tasks/${taskId}/attachments`, admin, { fileName: "secret-plan.txt", mimeType: "text/plain", data: Buffer.from("x").toString("base64") });
  assert.equal(upload.statusCode, 201, upload.body);
});

after(async () => {
  await app.close();
  await db.close();
  await dropDatabase();
  rmSync(testDir, { recursive: true, force: true });
});

test("only administrators can create an integration", async () => {
  assert.equal((await call("POST", "/api/users/integrations", member, { name: "Reports" })).statusCode, 403);
  const created = await call("POST", "/api/users/integrations", admin, { name: "Reports" });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().user.kind, "INTEGRATION");
  assert.equal(created.json().user.role, "MEMBER");
  integrationId = created.json().user.id;
});

test("integration tokens are always limited to reading", async () => {
  const issued = await call("POST", `/api/users/${integrationId}/tokens`, admin, { name: "Reports token", expiresInDays: 30, permissions: ["task:create", "task:delete"] });
  assert.equal(issued.statusCode, 201, issued.body);
  integration = { authorization: `Bearer ${issued.json().token}` };
  const listed = await call("GET", `/api/users/${integrationId}/tokens`, admin);
  assert.deepEqual(listed.json().tokens[0].permissions, ["task:read"]);
});

test("an integration sees only the projects it was added to", async () => {
  assert.deepEqual((await call("GET", "/api/projects", integration)).json().projects, []);
  assert.equal((await call("GET", `/api/projects/${projectId}`, integration)).statusCode, 403);
  assert.equal((await call("POST", `/api/projects/${projectId}/members`, admin, { userId: integrationId })).statusCode, 204);
  const projects = (await call("GET", "/api/projects", integration)).json().projects as Array<{ id: string }>;
  assert.deepEqual(projects.map((project) => project.id), [projectId]);
  for (const url of [`/api/projects/${hiddenProjectId}`, `/api/projects/${hiddenProjectId}/tasks`, `/api/projects/${hiddenProjectId}/phases`]) {
    assert.equal((await call("GET", url, integration)).statusCode, 403, url);
  }
});

test("an integration can read tasks, phases, tags, and project details", async () => {
  const project = await call("GET", `/api/projects/${projectId}`, integration);
  assert.equal(project.statusCode, 200, project.body);
  assert.equal(project.json().project.name, `Visible ${suffix}`);
  assert.equal((await call("GET", `/api/projects/${projectId}/phases`, integration)).json().phases[0].number, 1);
  const tasks = await call("GET", `/api/projects/${projectId}/tasks`, integration);
  assert.equal(tasks.json().tasks[0].title, "Visible task");
  assert.equal(tasks.json().tasks[0].assignee.name, "Agent");
  assert.equal(typeof tasks.json().page.hasMore, "boolean");
  assert.equal((await call("GET", `/api/tasks/${taskId}`, integration)).json().task.id, taskId);
  assert.equal((await call("GET", `/api/projects/${projectId}/tags`, integration)).json().tags[0].name, "shared");
  assert.equal((await call("GET", `/api/context?task=${taskId}`, integration)).json().project.id, projectId);
  assert.equal((await call("GET", "/api/auth/me", integration)).json().user.id, integrationId);
});

test("integration responses leave out private details", async () => {
  for (const url of ["/api/projects", `/api/projects/${projectId}`, `/api/projects/${projectId}/tasks`, `/api/tasks/${taskId}`, `/api/context?task=${taskId}`]) {
    const response = await call("GET", url, integration);
    assert.equal(response.statusCode, 200, url);
    for (const secret of ["@example.com", "hooks.example.com", "/private/repo/path", "secret-plan.txt", "internal-note"]) {
      assert.equal(response.body.includes(secret), false, `${url} exposed ${secret}`);
    }
  }
  const adminView = await call("GET", `/api/tasks/${taskId}`, admin);
  assert.ok(adminView.body.includes("secret-plan.txt"), "other callers still get the full response");
});

test("an integration can page through task updates without private details", async () => {
  const second = await call("POST", `/api/tasks/${taskId}/updates`, admin, { body: "second-note" });
  assert.equal(second.statusCode, 201, second.body);
  const url = `/api/tasks/${taskId}/updates?limit=1`;
  const first = await call("GET", url, integration);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().page.hasMore, true);
  const next = await call("GET", `${url}&cursor=${encodeURIComponent(first.json().page.nextCursor)}`, integration);
  assert.equal(next.statusCode, 200, next.body);
  assert.equal(next.json().page.hasMore, false);
  const updates = [...first.json().updates, ...next.json().updates] as Array<Record<string, unknown> & { author: Record<string, unknown> }>;
  assert.deepEqual(updates.map((update) => update.body).sort(), ["internal-note", "second-note"]);
  for (const update of updates) {
    assert.deepEqual(Object.keys(update).sort(), ["author", "authorId", "body", "createdAt", "id", "taskId", "updatedAt"]);
    assert.deepEqual(Object.keys(update.author).sort(), ["avatarUrl", "id", "kind", "name"]);
    assert.equal(update.author.name, "Admin");
  }
});

test("an integration cannot read updates in other projects, post updates, or read attachments and agent logs", async () => {
  const hidden = await call("GET", `/api/tasks/${hiddenTaskId}/updates`, integration);
  assert.equal(hidden.statusCode, 403, hidden.body);
  assert.equal(hidden.body.includes("hidden-note"), false);
  const posted = await call("POST", `/api/tasks/${taskId}/updates`, integration, { body: "from integration" });
  assert.equal(posted.statusCode, 403, posted.body);
  assert.match(posted.json().error, /task updates/);
  for (const suffix of ["attachments", "agent-logs"]) {
    assert.equal((await call("GET", `/api/tasks/${taskId}/${suffix}`, integration)).statusCode, 403, suffix);
  }
});

test("every other API route rejects an integration", async () => {
  const readable = new Set(["/api/auth/me", "/api/projects/", "/api/projects", "/api/projects/{id}", "/api/projects/{projectId}/phases", "/api/projects/{projectId}/tasks", "/api/projects/{projectId}/tags", "/api/tasks/{id}", "/api/tasks/{id}/updates", "/api/context/", "/api/context"]);
  const paths = (app as unknown as { swagger(): { paths: Record<string, Record<string, unknown>> } }).swagger().paths;
  // Signing in and using an invite or reset link need no identity, so there is none to reject.
  const open = new Set(["/api/auth/login", "/api/auth/links/check", "/api/auth/links/accept"]);
  let checked = 0;
  for (const [route, methods] of Object.entries(paths)) {
    if (!route.startsWith("/api/") || open.has(route)) continue;
    for (const method of Object.keys(methods).map((name) => name.toUpperCase() as Method)) {
      if (method === "GET" && readable.has(route)) continue;
      const url = route.replace(/\{(projectId)\}/g, projectId).replace(/\{[^}]+\}/g, taskId);
      const response = await call(method, url, integration, ["GET", "HEAD"].includes(method) ? undefined : {});
      assert.equal(response.statusCode, 403, `${method} ${route} returned ${response.statusCode}`);
      assert.match(response.json().error, /read-only/i, `${method} ${route}`);
      checked += 1;
    }
  }
  assert.ok(checked > 60, `expected to check the whole API, checked ${checked}`);
});

test("tasks and automations cannot be assigned to an integration", async () => {
  const patched = await call("PATCH", `/api/tasks/${taskId}`, admin, { assigneeId: integrationId });
  assert.equal(patched.statusCode, 400, patched.body);
  assert.match(patched.json().error, /integration/i);
  const rule = { name: "Assign", trigger: "TASK_CREATED", actorType: "ANY", conditions: [], actions: [{ field: "assigneeId", valueType: "static", value: integrationId }] };
  assert.equal((await call("POST", `/api/projects/${projectId}/automations`, admin, rule)).statusCode, 400);
  const valid = await call("POST", `/api/projects/${projectId}/automations`, admin, { ...rule, enabled: false, actions: [{ ...rule.actions[0], value: agentId }] });
  assert.equal(valid.statusCode, 201, valid.body);
  assert.equal((await call("PATCH", `/api/automations/${valid.json().automation.id}`, admin, { actions: rule.actions })).statusCode, 400);
});

test("agent settings and agent health do not apply to integrations", async () => {
  assert.equal((await call("PATCH", `/api/users/${integrationId}/webhook`, admin, { webhookUrl: "https://example.com/hook" })).statusCode, 400);
  const ops = (await call("GET", "/api/users/agents/ops", admin)).json().agents as Array<{ id: string }>;
  assert.equal(ops.some((agent) => agent.id === integrationId), false);
});

test("copying a project does not give the integration access to the copy", async () => {
  const copy = await call("POST", "/api/projects", admin, { name: `Copy ${suffix}`, key: `C${suffix}`.slice(0, 8), description: "", sourceProjectId: projectId });
  assert.equal(copy.statusCode, 201, copy.body);
  const members = (await call("GET", `/api/projects/${copy.json().project.id}`, admin)).json().project.members as Array<{ id: string }>;
  assert.ok(members.some((entry) => entry.id === agentId));
  assert.equal(members.some((entry) => entry.id === integrationId), false);
});

test("deleting an integration ends its access", async () => {
  assert.equal((await call("DELETE", `/api/users/${integrationId}`, member)).statusCode, 403);
  const deleted = await call("DELETE", `/api/users/${integrationId}`, admin);
  assert.equal(deleted.statusCode, 204, deleted.body);
  assert.equal((await call("GET", "/api/projects", integration)).statusCode, 401);
});
