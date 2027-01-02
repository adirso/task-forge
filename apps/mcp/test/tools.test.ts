import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { taskCreateSchema, taskUpdateSchema } from "@taskforge/contracts";
import { TaskForgeClient } from "../src/client.js";
import { loadConfig } from "../src/config.js";
import { createServer, FORWARDED_CREATE_FIELDS, FORWARDED_UPDATE_FIELDS } from "../src/server.js";

const token = "tf_unit_secret-value";
const id = (digit: number) => `${String(digit).repeat(8)}-0000-4000-8000-000000000000`;
type Reply = { status?: number; body: unknown } | Error;
type Sent = { method: string; path: string; body: unknown; headers: Headers };

/** An MCP client connected to the server, with TaskForge replaced by canned replies. */
async function connect(reply: (request: Sent) => Reply) {
  const sent: Sent[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const request = { method: init?.method ?? "GET", path: url.pathname + url.search, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init?.headers) };
    sent.push(request);
    const result = reply(request);
    if (result instanceof Error) throw result;
    return new Response(typeof result.body === "string" ? result.body : JSON.stringify(result.body), { status: result.status ?? 200 });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer(new TaskForgeClient({ url: "http://taskforge.test", token }, fetchImpl)).connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>).map((item) => item.text).join("\n");
    return { failed: result.isError === true, text };
  };
  return { client, call, sent };
}

const project = { id: id(1), key: "TF", name: "Demo", availableStatuses: ["TODO", "IN_PROGRESS", "DONE"] };
const task = (number: number) => ({ id: id(number + 1), projectId: project.id, number, title: `Task ${number}`, status: "TODO", dependencies: [] });
const taskforge = (request: Sent): Reply => {
  const url = new URL(request.path, "http://x");
  if (url.pathname === "/api/context") {
    const key = url.searchParams.get("task");
    return { body: { project, task: key ? task(Number(key.split("-")[1])) : null } };
  }
  if (url.pathname === "/api/auth/me") return { body: { user: { id: id(9), name: "Agent" } } };
  if (request.method === "POST" && url.pathname.endsWith("/updates")) return { status: 201, body: { update: { id: id(8), body: (request.body as { body: string }).body, createdAt: "now" } } };
  return { body: { task: { ...task(1), ...(request.body as object) } } };
};

test("every tool is described and closed to unknown fields", async () => {
  const { client } = await connect(taskforge);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["claim_next_task", "create_phase", "create_task", "get_context", "list_phases", "list_projects", "list_tasks", "post_update", "set_dependencies", "update_phase", "update_task"]);
  for (const tool of tools) {
    assert.ok(tool.description, tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  }
});

test("forwarded fields all exist in the API contract", () => {
  for (const field of FORWARDED_CREATE_FIELDS) assert.ok(field in taskCreateSchema.shape, field);
  for (const field of FORWARDED_UPDATE_FIELDS) assert.ok(field in taskUpdateSchema.shape, field);
});

test("unknown and invalid fields are named and nothing is sent to TaskForge", async () => {
  const { call, sent } = await connect(taskforge);
  for (const [name, args, expected] of [
    ["update_task", { task: "TF-1", dependencies: ["TF-2"] }, /Unknown field "dependencies".*Allowed fields:.*dependsOn/],
    ["create_task", { project: "TF", title: "x", definition_of_done: "y" }, /Unknown field "definition_of_done".*definitionOfDone/],
    ["update_task", { task: "TF-1", status: "In Progress" }, /status/],
    ["update_task", { task: "TF-1" }, /at least one field/],
    ["update_task", { task: "one", status: "DONE" }, /TF-12/],
    ["create_task", { project: "TF", title: "  " }, /title/],
    ["get_context", {}, /project or a task/],
    ["create_phase", { project: "TF", goal: "Plan", isActive: true }, /Unknown field "isActive"/],
    ["update_phase", { phaseId: "00000000-0000-4000-8000-000000000001", goal: "Plan", isActive: true }, /Unknown field "isActive"/],
    ["list_projects", { archived: true }, /Unknown field "archived"/],
  ] as const) {
    const result = await call(name, args);
    assert.equal(result.failed, true, name);
    assert.match(result.text, expected);
  }
  assert.deepEqual(sent, []);
});

test("keys and 'me' are resolved to the ids the API expects", async () => {
  const { call, sent } = await connect(taskforge);
  const result = await call("update_task", { task: "TF-1", assignee: "me", parent: "TF-2", dependsOn: ["TF-3", id(7)], dueDate: null });
  assert.equal(result.failed, false, result.text);
  const patch = sent.find((request) => request.method === "PATCH")!;
  assert.equal(patch.path, `/api/tasks/${id(2)}`);
  assert.deepEqual(patch.body, { assigneeId: id(9), parentId: id(3), dependencyIds: [id(4), id(7)], dueDate: null });
  assert.equal(patch.headers.get("authorization"), `Bearer ${token}`);
});

test("update_task forwards numbered evidence and review for the specified commit", async () => {
  const { call, sent } = await connect(taskforge);
  const ref = { number: 1, headSha: "b".repeat(40) };
  const changes = [
    { acceptanceCriteria: ["Export downloads"] },
    { criterionProof: { ...ref, type: "TEST", value: "npm test" } },
    { criterionReview: { ...ref, decision: "ACCEPTED" } },
  ];
  for (const change of changes) {
    const result = await call("update_task", { task: "TF-1", ...change });
    assert.equal(result.failed, false, result.text);
  }
  assert.deepEqual(sent.filter(request => request.method === "PATCH").map(request => request.body), changes);
});

test("API refusals keep their message, status, and field names", async () => {
  const denied = await connect(() => ({ status: 403, body: { error: "You are not a member of this project" } }));
  assert.match((await denied.call("get_context", { project: "TF" })).text, /403.*You are not a member of this project/);
  const invalid = await connect((request) => request.method === "GET" ? taskforge(request) : { status: 400, body: { error: "Validation failed", issues: [{ path: ["branch"], message: "Too long" }] } });
  const result = await invalid.call("update_task", { task: "TF-1", branch: "b" });
  assert.equal(result.failed, true);
  assert.match(result.text, /Validation failed.*branch: Too long/);
  const rejected = await connect(() => ({ status: 401, body: { error: "Invalid or expired credentials" } }));
  assert.match((await rejected.call("list_projects")).text, /401.*TASKFORGE_TOKEN/);
});

test("the token never reaches a result or an error", async () => {
  for (const reply of [
    new Error(`connect failed for Bearer ${token}`),
    { status: 500, body: `<html>${token}</html>` },
    { status: 400, body: { error: `bad ${token} and tfr_other-run-secret` } },
    { body: { projects: [{ ...project, name: `echo ${token}` }] } },
  ]) {
    const { call } = await connect(() => reply);
    const { text } = await call("list_projects");
    assert.doesNotMatch(text, /unit_secret|other-run/);
  }
});

test("an unreachable or unexpected server gives a clear error", async () => {
  const offline = await connect(() => new TypeError("fetch failed"));
  assert.match((await offline.call("list_projects")).text, /Could not reach TaskForge at http:\/\/taskforge\.test/);
  const html = await connect(() => ({ body: "<html>login</html>" }));
  const result = await html.call("list_projects");
  assert.equal(result.failed, true);
  assert.match(result.text, /did not return JSON/);
});

test("configuration problems are explained without printing values", () => {
  assert.deepEqual(loadConfig({ TASKFORGE_URL: "http://localhost:4000/", TASKFORGE_TOKEN: ` ${token}\n` }), { url: "http://localhost:4000", token });
  assert.equal(loadConfig({ TASKFORGE_API_URL: "http://localhost:4000", TASKFORGE_TOKEN: token }).url, "http://localhost:4000", "Smithy runs provide TASKFORGE_API_URL");
  assert.throws(() => loadConfig({ TASKFORGE_URL: "http://localhost:4000" }), /TASKFORGE_TOKEN is required/);
  assert.throws(() => loadConfig({ TASKFORGE_TOKEN: token }), /TASKFORGE_URL is required/);
  for (const url of ["localhost:4000", "ftp://host", "http://user:hunter2@host"])
    assert.throws(() => loadConfig({ TASKFORGE_URL: url, TASKFORGE_TOKEN: token }), (error: Error) => /TASKFORGE_URL must/.test(error.message) && !/hunter2|tf_unit/.test(error.message), url);
  assert.throws(() => loadConfig({ TASKFORGE_URL: "http://host", TASKFORGE_TOKEN: "tf_a\nb" }), (error: Error) => /TASKFORGE_TOKEN/.test(error.message) && !/tf_a/.test(error.message));
});
