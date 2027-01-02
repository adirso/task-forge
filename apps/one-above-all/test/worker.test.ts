import assert from "node:assert/strict";
import test from "node:test";
import type { ManagementSnapshot, TaskManagementAction } from "@taskforge/contracts";
import { ApiError, TaskForgeApi, type ManagedProject, type ManagerApi } from "../src/api.js";
import { loadConfig } from "../src/config.js";
import { Manager } from "../src/worker.js";

const policy = { managerAgentId: "boss", implementerAgentId: "impl", reviewerAgentId: "rev", maxActiveTasks: 1 };
const project = (key: string, managerAgentId: string | null = "boss") => ({ id: key, key, managementPolicy: managerAgentId ? { ...policy, managerAgentId } : null }) as ManagedProject;
function snapshot(key: string, serverTime = "2026-01-01T12:00:00.000Z"): ManagementSnapshot {
  return {
    serverTime, project: { id: key, key, name: key }, policy, workflow: { implementationQueue: "TODO" } as ManagementSnapshot["workflow"], activePhase: { id: "phase", number: 1 },
    agents: [{ id: "impl", name: "Builder", unavailableReason: null, busyTasks: 0, maxConcurrency: null }],
    tasks: [{ id: `${key}-task`, number: 1, title: "Task", status: "BACKLOG", priority: "MEDIUM", position: 1, assigneeId: null, assigneeKind: null, active: false, blockedBy: [], runCount: 0, runLimit: 6, next: { role: "IMPLEMENTER", kind: "IMPLEMENTATION", agentId: "impl" }, dispatch: null, hold: null, latestRun: null }],
  };
}
function fakeApi(overrides: Partial<ManagerApi> = {}) {
  const acted: Array<[string, TaskManagementAction["action"]]> = [];
  const api: ManagerApi = { me: async () => "boss", projects: async () => [project("A"), project("B")], snapshot: async (id) => snapshot(id), act: async (id, action) => { acted.push([id, action.action]); }, ...overrides };
  return { api, acted };
}

test("one process manages every project that selected it, and a broken one does not stop the rest", async () => {
  const { api, acted } = fakeApi({ projects: async () => [project("A"), project("OFF", null), project("OTHER", "someone"), project("B")], snapshot: async (id) => { if (id === "A") throw new ApiError(500, "token=abc broke"); return snapshot(id); } });
  const lines: string[] = [];
  const manager = new Manager(api, (line) => lines.push(line));
  assert.equal(await manager.runCycle(), false);
  await manager.runCycle();
  assert.deepEqual(acted, [["B-task", "DISPATCH"], ["B-task", "DISPATCH"]]);
  assert.deepEqual(lines.filter((line) => line.startsWith("A:")), ["A: token=[REDACTED] broke"], "reported once, without the secret");
});

test("a step TaskForge keeps refusing is handed to a person after 15 minutes", async () => {
  let minutes = 0;
  const actions: TaskManagementAction[] = [];
  const { api } = fakeApi({
    projects: async () => [project("A")],
    snapshot: async (id) => snapshot(id, new Date(Date.parse("2026-01-01T12:00:00.000Z") + minutes * 60_000).toISOString()),
    act: async (_id, action) => { actions.push(action); if (action.action !== "HOLD") throw new ApiError(400, "Agent project budget is exhausted"); },
  });
  const lines: string[] = [];
  const manager = new Manager(api, (line) => lines.push(line));
  for (minutes of [0, 5, 14]) assert.equal(await manager.runCycle(), true);
  assert.ok(actions.every((action) => action.action === "DISPATCH"));
  assert.equal(lines.length, 1);
  minutes = 15;
  await manager.runCycle();
  assert.deepEqual(actions.at(-1), { action: "HOLD", expectedStatus: "BACKLOG", expectedAssigneeId: null, reason: "The next step could not start: Agent project budget is exhausted" });
});

test("stopping ends the wait and starts no new project", async () => {
  const abort = new AbortController();
  const { api, acted } = fakeApi();
  const act = api.act;
  api.act = async (id, action) => { await act(id, action); abort.abort(); };
  await new Manager(api, () => undefined).run(60_000, abort.signal);
  assert.deepEqual(acted, [["A-task", "DISPATCH"]]);

  const idle = new AbortController();
  const running = new Manager(fakeApi({ projects: async () => [] }).api, () => undefined).run(60_000, idle.signal);
  setTimeout(() => idle.abort(), 10);
  await running;
});

test("the client sends each request once and hides secrets in errors", async () => {
  let calls = 0;
  const client = (respond: () => Response | Promise<Response>) => new TaskForgeApi("http://taskforge", "tf_secret", async (_url, init) => { calls += 1; assert.equal(new Headers(init?.headers).get("authorization"), "Bearer tf_secret"); return respond(); });
  const action = { action: "DISPATCH", expectedStatus: "BACKLOG", expectedAssigneeId: null } as const;
  await assert.rejects(client(() => Response.json({ error: "Changed by tf_secret" }, { status: 409 })).act("t", action), (error: ApiError) => error.refused && error.message === "Changed by tf_[REDACTED]");
  await assert.rejects(client(() => new Response("<html>", { status: 502 })).me(), /HTTP 502/);
  await assert.rejects(client(() => new Response("<html>")).me(), /did not return JSON/);
  await assert.rejects(client(() => { throw new TypeError("fetch failed for tf_secret"); }).me(), (error: ApiError) => !error.refused && error.message === "Could not reach TaskForge");
  assert.equal(calls, 4);
});

test("configuration is validated without repeating the token", () => {
  assert.deepEqual(loadConfig({ ONE_ABOVE_ALL_TOKEN: "tf_a", TASKFORGE_API_URL: "http://host:4000/" }), { apiUrl: "http://host:4000", token: "tf_a", pollIntervalMs: 10_000 });
  assert.throws(() => loadConfig({}), /ONE_ABOVE_ALL_TOKEN is required/);
  for (const TASKFORGE_API_URL of ["nope", "ftp://host", "http://user:pass@host"]) assert.throws(() => loadConfig({ ONE_ABOVE_ALL_TOKEN: "tf_a", TASKFORGE_API_URL }), /TASKFORGE_API_URL/);
  for (const ONE_ABOVE_ALL_POLL_INTERVAL_MS of ["0", "abc", "999999"]) assert.throws(() => loadConfig({ ONE_ABOVE_ALL_TOKEN: "tf_a", ONE_ABOVE_ALL_POLL_INTERVAL_MS }), /POLL_INTERVAL/);
});
