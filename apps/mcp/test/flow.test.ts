import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

// A real MCP client talks over stdio to the real server process, which calls the real API.
const directory = mkdtempSync(path.join(tmpdir(), "taskforge-mcp-"));
Object.assign(process.env, { DATABASE_DRIVER: "sqlite", DATABASE_PATH: path.join(directory, "test.db"), ATTACHMENTS_PATH: path.join(directory, "attachments"), JWT_SECRET: "test-secret-at-least-long-enough", TEST: "1", SENSITIVE_RATE_LIMIT: "10000" });
const { db } = await import("../../api/src/db/database.js");
const { buildApp } = await import("../../api/src/app.js");
const { createJwt } = await import("../../api/src/lib/auth.js");
const app = await buildApp();
const [adminId, agentId] = [randomUUID(), randomUUID()];
const admin = { authorization: `Bearer ${createJwt({ id: adminId, kind: "HUMAN", role: "ADMIN" })}` };
const open: Array<{ close: () => Promise<void> }> = [];
let url = "";

async function api(method: "GET" | "POST", route: string, payload?: object) {
  const response = await app.inject({ method, url: route, headers: admin, ...(payload ? { payload } : {}) });
  assert.ok(response.statusCode < 300, response.body);
  return response.body ? response.json() : {};
}

async function connect(permissions: string[] | null) {
  const { token } = await api("POST", `/api/users/${agentId}/tokens`, { name: "mcp", expiresInDays: 1, ...(permissions ? { permissions } : {}) }) as { token: string };
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "src/index.ts"], cwd: fileURLToPath(new URL("..", import.meta.url)), env: { PATH: process.env.PATH!, TASKFORGE_URL: url, TASKFORGE_TOKEN: token }, stderr: "pipe" });
  let output = "";
  transport.stderr?.on("data", (chunk) => { output += String(chunk); });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  open.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>).map((item) => item.text).join("\n");
    output += text;
    return { failed: result.isError === true, text, json: () => JSON.parse(text) };
  };
  return { call, token, output: () => output };
}

before(async () => {
  await app.listen({ port: 0, host: "127.0.0.1" });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  for (const [id, kind, role] of [[adminId, "HUMAN", "ADMIN"], [agentId, "AGENT", "MEMBER"]])
    await db.prepare("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, `${id}@example.com`, kind, kind, role, new Date().toISOString());
  const visible = await api("POST", "/api/projects", { key: "MCP", name: "Visible", description: "" });
  await api("POST", `/api/projects/${visible.project.id}/members`, { userId: agentId });
  await api("POST", `/api/projects/${visible.project.id}/tasks`, { title: "Ready work", status: "TODO", definitionOfDone: "It works" });
  const hidden = await api("POST", "/api/projects", { key: "HID", name: "Hidden", description: "" });
  await api("POST", `/api/projects/${hidden.project.id}/tasks`, { title: "Private work" });
});
after(async () => {
  for (const client of open) await client.close();
  await app.close();
  await db.close();
  rmSync(directory, { recursive: true, force: true });
});

test("an agent reads context, claims a task, updates it, and posts an update", async () => {
  const { call, token, output } = await connect(null);
  assert.deepEqual((await call("list_projects")).json().projects.map((project: { key: string }) => project.key), ["MCP"]);
  const context = (await call("get_context", { project: "MCP" })).json();
  assert.ok(context.project.availableStatuses.includes("IN_PROGRESS"));
  assert.equal((await call("list_tasks", { project: "MCP", status: "TODO" })).json().tasks[0].key, "MCP-1");

  const claimed = (await call("claim_next_task", { project: "MCP" })).json().task;
  assert.deepEqual([claimed.key, claimed.status, claimed.assigneeId], ["MCP-1", "IN_PROGRESS", agentId]);
  assert.equal((await call("get_context", { task: "MCP-1" })).json().task.definitionOfDone, "It works");
  assert.equal((await call("update_task", { task: "MCP-1", status: "DONE", branch: "agent/mcp" })).json().task.status, "DONE");
  assert.equal((await call("post_update", { task: "MCP-1", body: "Finished through MCP" })).failed, false);

  const created = (await call("create_task", { project: "MCP", title: "Follow-up", dependsOn: ["MCP-1"] })).json().task;
  assert.deepEqual([created.key, created.dependsOn], ["MCP-2", ["MCP-1"]]);
  assert.deepEqual((await call("set_dependencies", { task: "MCP-2", dependsOn: [] })).json().task.dependsOn, []);

  const saved = (await api("GET", "/api/context?task=MCP-1")).task;
  assert.deepEqual([saved.status, saved.branch, saved.updates[0].body, saved.updates[0].author.id], ["DONE", "agent/mcp", "Finished through MCP", agentId]);
  assert.ok(!output().includes(token), "the token is not in any output");
});

test("project membership is enforced for keys and ids", async () => {
  const { call } = await connect(null);
  const hidden = (await api("GET", "/api/context?task=HID-1")).task as { id: string };
  for (const [name, args] of [["get_context", { project: "HID" }], ["list_tasks", { project: "HID" }], ["update_task", { task: "HID-1", title: "x" }], ["update_task", { task: hidden.id, title: "x" }], ["post_update", { task: hidden.id, body: "x" }], ["create_task", { project: "HID", title: "x" }]] as const) {
    const result = await call(name, args);
    assert.equal(result.failed, true, name);
    assert.match(result.text, /403.*not a member/i, name);
    assert.doesNotMatch(result.text, /Private work/);
  }
});

test("token permissions are enforced", async () => {
  const { call, token, output } = await connect(["task:read"]);
  assert.equal((await call("get_context", { task: "MCP-2" })).failed, false);
  for (const [name, args, scope] of [["claim_next_task", { project: "MCP" }, "task:claim"], ["create_task", { project: "MCP", title: "x" }, "task:create"], ["update_task", { task: "MCP-2", status: "TODO" }, "task:update:status"], ["set_dependencies", { task: "MCP-2", dependsOn: [] }, "task:update:meta"], ["post_update", { task: "MCP-2", body: "x" }, "task:update:notes"]] as const) {
    const result = await call(name, args);
    assert.equal(result.failed, true, name);
    assert.ok(result.text.includes(scope), `${name}: ${result.text}`);
  }
  assert.ok(!output().includes(token));
});
