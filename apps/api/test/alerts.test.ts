import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { useIsolatedDatabase } from "./support/isolated-database.js";

const testDir = mkdtempSync(path.join(tmpdir(), "taskforge-alerts-"));
const dropDatabase = await useIsolatedDatabase(testDir);
Object.assign(process.env, { ATTACHMENTS_PATH: path.join(testDir, "attachments"), JWT_SECRET: "test-secret-at-least-long-enough", TEST: "1", SENSITIVE_RATE_LIMIT: "10000" });

const { db } = await import("../src/db/database.js");
const { buildApp } = await import("../src/app.js");
const { createJwt } = await import("../src/lib/auth.js");
const { createUnitOfWork } = await import("../src/infrastructure/database.js");
const { AlertDispatcher, ALERT_MAX_ATTEMPTS } = await import("../src/application/alert-dispatcher.js");
const { TelegramChannel } = await import("../src/lib/telegram.js");
const { decryptSecret } = await import("../src/lib/token-crypto.js");
const { config } = await import("../src/config.js");

const TOKEN = "123456789:AAtest_token_that_is_long_enough_12345";
type Reply = { status: number; body: unknown } | Error;
/** Stands in for api.telegram.org and records what TaskForge asked of it. */
const telegram = {
  calls: [] as Array<{ url: string; method: string; body: Record<string, unknown> }>,
  updates: [] as unknown[],
  sendReplies: [] as Reply[],
  bot: { id: 123456789, is_bot: true, username: "forge_test_bot" },
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").at(-1)!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    telegram.calls.push({ url, method, body });
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
    if (method === "getMe") return url.includes("wrong") ? reply(401, { ok: false, description: "Unauthorized" }) : reply(200, { ok: true, result: telegram.bot });
    if (method === "getUpdates") {
      const offset = Number(body.offset ?? 0);
      telegram.updates = telegram.updates.filter((update) => (update as { update_id: number }).update_id >= offset);
      return reply(200, { ok: true, result: telegram.updates });
    }
    const next = telegram.sendReplies.shift();
    if (next instanceof Error) throw next;
    return next ? reply(next.status, next.body) : reply(200, { ok: true, result: {} });
  }) as typeof fetch,
  sent: () => telegram.calls.filter((call) => call.method === "sendMessage"),
};

const channel = new TelegramChannel(telegram.fetch);
const app = await buildApp({ alertChannel: channel });
let clock = Date.now();
const logs: unknown[] = [];
const dispatcher = new AlertDispatcher(createUnitOfWork(db), channel, (value: string) => decryptSecret(value, config.tokenEncryptionKey), {
  now: () => new Date(clock), logger: { warn: (...entry: unknown[]) => { logs.push(entry); } },
});

type Person = { id: string; headers: { authorization: string } };
const person = (role: "ADMIN" | "MEMBER"): Person => { const id = randomUUID(); return { id, headers: { authorization: `Bearer ${createJwt({ id, kind: "HUMAN", role })}` } }; };
const admin = person("ADMIN");
const owner = person("MEMBER");
const outsider = person("MEMBER");
const agentId = randomUUID();
const agent = { authorization: `Bearer ${createJwt({ id: agentId, kind: "AGENT", role: "MEMBER" })}` };
let projectId = "";
let updateId = 1;

const call = async (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, who: Person | { headers: { authorization: string } }, payload?: Record<string, unknown>, expected?: number) => {
  const response = await app.inject({ method, url: `/api${url}`, headers: who.headers, ...(payload ? { payload } : {}) });
  if (expected) assert.equal(response.statusCode, expected, response.body);
  else assert.ok(response.statusCode < 300, `${method} ${url}: ${response.statusCode} ${response.body}`);
  return response.body ? response.json() : null;
};
const newTask = async (title: string, status = "PENDING_DECISION") => (await call("POST", `/projects/${projectId}/tasks`, owner, { title, status })).task as { id: string; number: number };
const setStatus = (id: string, status: string) => call("PATCH", `/tasks/${id}`, owner, { status });
const deliveries = async () => (await call("GET", "/alerts/deliveries", admin)).deliveries as Array<Record<string, unknown>>;
const configure = () => call("PUT", "/alerts/channel", admin, { token: TOKEN, publicUrl: "http://192.168.0.10:5173/" });

async function connect(who: Person, chatId: number) {
  const { url } = await call("POST", "/alerts/link", who);
  const code = new URL(url).searchParams.get("start");
  telegram.updates.push({ update_id: updateId++, message: { text: `/start ${code}`, chat: { id: chatId, type: "private" }, from: { id: chatId, username: `user${chatId}` } } });
  return (await call("POST", "/alerts/link/check", who)).alerts;
}

before(async () => {
  await app.ready();
  const now = new Date().toISOString();
  const insert = "INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)";
  for (const [who, name, role] of [[admin, "Admin", "ADMIN"], [owner, "Owner", "MEMBER"], [outsider, "Outsider", "MEMBER"]] as const) await db.prepare(insert).run(who.id, `${who.id}@example.com`, name, "HUMAN", role, now);
  await db.prepare(insert).run(agentId, `${agentId}@example.com`, "Agent", "AGENT", "MEMBER", now);
  const { project } = await call("POST", "/projects", owner, { name: "Alerts", key: "ALR", description: "" });
  projectId = project.id;
  await call("PATCH", `/projects/${projectId}`, owner, { availableStatuses: ["TODO", "IN_PROGRESS", "APPROVED", "PENDING_DECISION", "DONE"], defaultStatus: "TODO" });
  await call("POST", `/projects/${projectId}/members`, owner, { userId: agentId });
});

beforeEach(async () => {
  for (const table of ["alert_deliveries", "alert_subscriptions", "alert_channels", "tasks"]) await db.prepare(`DELETE FROM ${table}`).run();
  Object.assign(telegram, { calls: [], updates: [], sendReplies: [] });
  logs.length = 0;
  clock = Date.now();
});

after(async () => {
  await app.close();
  await db.close();
  await dropDatabase();
  rmSync(testDir, { recursive: true, force: true });
});

test("a new waiting item sends one alert with a link to the task", async () => {
  await configure();
  const old = await newTask("Waiting before alerts were on");
  const status = await connect(owner, 501);
  assert.deepEqual([status.connected, status.enabled, status.destinationLabel], [true, true, "@user501"]);
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 0, "items that were already waiting stay quiet");

  const task = await newTask("Pick a provider");
  await dispatcher.tick();
  await dispatcher.tick();
  clock += 60 * 60_000;
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 1);
  const { body } = telegram.sent()[0]!;
  assert.equal(body.chat_id, "501");
  assert.match(String(body.text), /waiting for a decision/);
  assert.ok(String(body.text).includes(`ALR-${task.number}: Pick a provider`));
  assert.ok(String(body.text).endsWith(`http://192.168.0.10:5173/?view=board&project=ALR&task=ALR-${task.number}`));

  await setStatus(old.id, "TODO");
  await dispatcher.tick();
  await setStatus(old.id, "PENDING_DECISION");
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 2, "an item that comes back is new again");
});

test("two servers checking at the same time send one alert", async () => {
  await configure();
  await connect(owner, 501);
  await newTask("Only once");
  const other = new AlertDispatcher(createUnitOfWork(db), channel, (value: string) => decryptSecret(value, config.tokenEncryptionKey), { now: () => new Date(clock) });
  await Promise.all([dispatcher.tick(), other.tick()]);
  assert.equal(telegram.sent().length, 1);
});

test("questions, plans, merges and failed runs alert without their contents", async () => {
  await configure();
  await connect(owner, 501);
  const now = new Date().toISOString();
  const run = "INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, kind, status, control_state, input_request, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, 'IMPLEMENTATION', ?, ?, ?, ?, ?, ?)";
  const question = await newTask("Question", "IN_PROGRESS");
  await db.prepare(run).run(randomUUID(), question.id, projectId, owner.id, "RUNNING", "WAITING_FOR_INPUT", "Use key hunter2-question?", null, now, now);
  const failed = await newTask("Failure for token=hunter2-title", "IN_PROGRESS");
  await db.prepare(run).run(randomUUID(), failed.id, projectId, owner.id, "FAILED", "ACTIVE", null, "password hunter2-error", now, now);
  const planned = await newTask("Plan", "IN_PROGRESS");
  const planRun = randomUUID();
  await db.prepare(run).run(planRun, planned.id, projectId, owner.id, "RUNNING", "ACTIVE", null, null, now, now);
  await db.prepare("INSERT INTO agent_plans (id, task_id, source_run_id, version, status, summary, risks, acceptance_evidence, requires_approval, items, created_task_ids, idempotency_key, proposed_by_id, created_at) VALUES (?, ?, ?, 1, 'PROPOSED', 'Rotate hunter2-plan', '[]', '[]', 1, '[]', '[]', 'plan', ?, ?)").run(randomUUID(), planned.id, planRun, agentId, now);
  await newTask("Merge", "APPROVED");
  await dispatcher.tick();
  const text = telegram.sent().map((entry) => String(entry.body.text)).join("\n");
  assert.equal(telegram.sent().length, 4);
  assert.match(text, /plan that needs your approval/);
  assert.match(text, /asked a question/);
  assert.match(text, /run failed/);
  assert.match(text, /merge decision/);
  assert.doesNotMatch(text, /hunter2/);
});

test("requests from One Above All are sent once, without the details", async () => {
  await configure();
  await connect(owner, 501);
  const policy = { managerAgentId: randomUUID(), implementerAgentId: randomUUID(), reviewerAgentId: randomUUID(), maxActiveTasks: 1 };
  await db.prepare("UPDATE projects SET management_policy = ? WHERE id = ?").run(JSON.stringify(policy), projectId);
  const phaseId = String((await db.prepare("SELECT id FROM phases WHERE project_id = ? AND is_active = 1").get(projectId))!.id);
  for (const kind of ["STUCK", "RUN_LIMIT"]) {
    const task = await newTask(`Held ${kind}`, "IN_PROGRESS");
    await db.prepare("UPDATE tasks SET phase_id = ? WHERE id = ?").run(phaseId, task.id);
    await db.prepare("INSERT INTO task_holds (task_id, id, kind, reason, held_at) VALUES (?, ?, ?, 'password hunter2-reason', ?)").run(task.id, randomUUID(), kind, new Date().toISOString());
  }
  await dispatcher.tick();
  await dispatcher.tick();
  const text = telegram.sent().map((entry) => String(entry.body.text)).join("\n");
  assert.equal(telegram.sent().length, 2);
  assert.match(text, /stopped working on this task/);
  assert.match(text, /used all its agent runs/);
  assert.doesNotMatch(text, /hunter2/);
  await db.prepare("UPDATE projects SET management_policy = NULL WHERE id = ?").run(projectId);
});

test("alerts reach only people who can see the item, and access is checked again before a retry", async () => {
  await configure();
  await connect(outsider, 601);
  await connect(admin, 701);
  const task = await newTask("Private decision");
  await dispatcher.tick();
  assert.deepEqual(telegram.sent().map((entry) => entry.body.chat_id), ["701"]);

  await call("POST", `/projects/${projectId}/members`, owner, { userId: outsider.id });
  await call("PATCH", `/tasks/${task.id}`, owner, { assigneeId: outsider.id });
  telegram.sendReplies.push({ status: 500, body: { ok: false } });
  await dispatcher.tick();
  assert.equal(telegram.sent().at(-1)!.body.chat_id, "601");
  const attempts = telegram.sent().length;
  await call("PATCH", `/tasks/${task.id}`, owner, { assigneeId: null });
  clock += 60 * 60_000;
  await dispatcher.tick();
  assert.equal(telegram.sent().length, attempts, "no retry after access is lost");
});

test("failed sends are retried with a limit and shown to administrators, and the task change still works", async () => {
  await configure();
  await connect(owner, 501);
  telegram.sendReplies = Array.from({ length: 20 }, () => new Error(`connect failed for ${TOKEN}`));
  const task = await newTask("Telegram is down");
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 1);
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 1, "waits before trying again");
  for (let index = 0; index < 10; index += 1) { clock += 60 * 60_000; await dispatcher.tick(); }
  assert.equal(telegram.sent().length, ALERT_MAX_ATTEMPTS);
  const [delivery] = await deliveries();
  assert.deepEqual([delivery!.status, delivery!.attemptCount, delivery!.lastError, delivery!.userName, delivery!.taskNumber], ["FAILED", ALERT_MAX_ATTEMPTS, "Could not reach Telegram", "Owner", task.number]);
  assert.ok(!JSON.stringify([logs, delivery]).includes(TOKEN));
  assert.match((await call("GET", "/alerts", owner)).alerts.lastError, /Could not reach Telegram/);
  await setStatus(task.id, "DONE");
});

test("a retry succeeds, waits as long as Telegram asks, and stops at once when the person blocked the bot", async () => {
  await configure();
  await connect(owner, 501);
  telegram.sendReplies.push({ status: 429, body: { ok: false, parameters: { retry_after: 600 } } });
  await newTask("Slow down");
  await dispatcher.tick();
  clock += 599_000;
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 1);
  clock += 2_000;
  await dispatcher.tick();
  assert.deepEqual((await deliveries()).map((entry) => [entry.status, entry.attemptCount]), [["DELIVERED", 2]]);

  telegram.sendReplies.push({ status: 403, body: { ok: false, description: "Forbidden: bot was blocked by the user" } });
  await newTask("Blocked");
  await dispatcher.tick();
  clock += 60 * 60_000;
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 3);
  assert.equal((await deliveries()).filter((entry) => entry.status === "FAILED").length, 1);
});

test("each person can turn alerts off and on, send a test, and disconnect", async () => {
  await configure();
  await call("POST", "/alerts/test", owner, undefined, 400);
  await call("PATCH", "/alerts", owner, { enabled: true }, 400);
  await connect(owner, 501);
  await call("POST", "/alerts/test", owner);
  assert.match(String(telegram.sent()[0]!.body.text), /test alert/i);
  telegram.sendReplies.push({ status: 403, body: { ok: false } });
  assert.match((await call("POST", "/alerts/test", owner, undefined, 400)).error, /blocked/);

  telegram.calls = [];
  assert.equal((await call("PATCH", "/alerts", owner, { enabled: false })).alerts.enabled, false);
  await newTask("While off");
  await dispatcher.tick();
  await call("PATCH", "/alerts", owner, { enabled: true });
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 0, "turning alerts on does not replay old items");
  await newTask("While on");
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 1);
  assert.equal((await call("DELETE", "/alerts/link", owner)).alerts.connected, false);
  await newTask("After disconnecting");
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 1);
});

test("a link code works once, only in a private chat, and only before it expires", async () => {
  await configure();
  const code = new URL((await call("POST", "/alerts/link", owner)).url).searchParams.get("start")!;
  const start = (chat: Record<string, unknown>, text = `/start ${code}`) => telegram.updates.push({ update_id: updateId++, message: { text, chat, from: { id: 1, first_name: "Someone" } } });
  start({ id: -100, type: "group" });
  start({ id: 42, type: "private" }, "/start not-the-code");
  assert.equal((await call("POST", "/alerts/link/check", owner)).alerts.connected, false);
  await db.prepare("UPDATE alert_subscriptions SET link_expires_at = '2020-01-01T00:00:00.000Z'").run();
  start({ id: 42, type: "private" });
  assert.equal((await call("POST", "/alerts/link/check", owner)).alerts.connected, false);

  // One person's check may collect another person's message.
  const ownerCode = new URL((await call("POST", "/alerts/link", owner)).url).searchParams.get("start")!;
  start({ id: 77, type: "private" }, `/start ${ownerCode}`);
  await call("POST", "/alerts/link", outsider);
  await call("POST", "/alerts/link/check", outsider);
  assert.equal((await call("GET", "/alerts", owner)).alerts.connected, true);
  start({ id: 78, type: "private" }, `/start ${ownerCode}`);
  await call("POST", "/alerts/link/check", outsider);
  const row = await db.prepare("SELECT destination FROM alert_subscriptions WHERE user_id = ?").get(owner.id);
  assert.equal(row?.destination, "77");
});

test("only administrators manage the bot, agents have no alerts, and the token is never returned", async () => {
  await call("PUT", "/alerts/channel", owner, { token: TOKEN, publicUrl: "http://a.example" }, 403);
  await call("GET", "/alerts/deliveries", owner, undefined, 403);
  await call("GET", "/alerts", { headers: agent }, undefined, 403);
  await call("POST", "/alerts/link", owner, undefined, 400);
  await call("PUT", "/alerts/channel", admin, { token: "123456789:wrong_token_that_is_long_enough_1234567", publicUrl: "http://a.example" }, 400);
  await call("PUT", "/alerts/channel", admin, { token: TOKEN, publicUrl: "javascript:alert(1)" }, 400);
  const saved = await configure();
  assert.deepEqual(saved.channel, { channel: "TELEGRAM", accountName: "forge_test_bot", publicUrl: "http://192.168.0.10:5173" });
  const stored = await db.prepare("SELECT * FROM alert_channels").get();
  assert.ok(!JSON.stringify([saved, stored, await call("GET", "/alerts/channel", admin)]).includes(TOKEN));

  await connect(owner, 501);
  await call("PUT", "/alerts/channel", admin, { publicUrl: "https://tasks.example" });
  assert.equal((await call("GET", "/alerts", owner)).alerts.connected, true, "changing the address keeps connections");
  telegram.bot = { id: 999, is_bot: true, username: "other_bot" };
  await configure();
  assert.equal((await call("GET", "/alerts", owner)).alerts.connected, false, "another bot cannot write to people who never started it");
  await call("DELETE", "/alerts/channel", admin);
  assert.equal((await call("GET", "/alerts", owner)).alerts.available, false);
});
