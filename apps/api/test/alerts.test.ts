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
const { AlertReader } = await import("../src/application/alert-reader.js");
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
  readReplies: [] as Reply[],
  messageId: 1000,
  bot: { id: 123456789, is_bot: true, username: "forge_test_bot" },
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").at(-1)!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    telegram.calls.push({ url, method, body });
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
    if (method === "getMe") return url.includes("wrong") ? reply(401, { ok: false, description: "Unauthorized" }) : reply(200, { ok: true, result: telegram.bot });
    if (method === "getUpdates") {
      const failure = telegram.readReplies.shift();
      if (failure instanceof Error) throw failure;
      if (failure) return reply(failure.status, failure.body);
      const offset = Number(body.offset ?? 0);
      telegram.updates = telegram.updates.filter((update) => (update as { update_id: number }).update_id >= offset);
      return reply(200, { ok: true, result: telegram.updates });
    }
    if (method !== "sendMessage") return reply(200, { ok: true, result: true });
    const next = telegram.sendReplies.shift();
    if (next instanceof Error) throw next;
    return next ? reply(next.status, next.body) : reply(200, { ok: true, result: { message_id: telegram.messageId += 1 } });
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
const newReader = () => new AlertReader(createUnitOfWork(db), channel, (value: string) => decryptSecret(value, config.tokenEncryptionKey), {
  now: () => new Date(clock), logger: { warn: (...entry: unknown[]) => { logs.push(entry); } },
});
let reader = newReader();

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
  assert.match(await say(chatId, `/start ${code}`), /^Connected to TaskForge as /);
  telegram.calls = [];
  return (await call("GET", "/alerts", who)).alerts;
}

/** Deliver one update to the bot and return what it said back. */
async function deliver(update: Record<string, unknown>) {
  telegram.updates.push({ update_id: updateId++, ...update });
  const before = telegram.sent().length;
  await reader.tick();
  return telegram.sent().slice(before).map((entry) => String(entry.body.text)).join("\n");
}
const from = (chatId: number) => ({ id: chatId, username: `user${chatId}` });
const say = (chatId: number, text: string | undefined, replyTo?: number, chatType = "private") => deliver({ message: { message_id: telegram.messageId += 1, text, chat: { id: chatId, type: chatType }, from: from(chatId), ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } });
const press = (chatId: number, messageId: number, data: string, chatType = "private") => deliver({ callback_query: { id: "press", data, from: from(chatId), message: { message_id: messageId, chat: { id: chatId, type: chatType } } } });

/** A task whose agent waits for an answer. */
async function ask(title: string, question = "Use key hunter2-question?") {
  const task = await newTask(title, "IN_PROGRESS");
  const [runId, now] = [randomUUID(), new Date().toISOString()];
  await db.prepare("INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, assigned_agent_id, kind, status, control_state, control_version, input_request, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'IMPLEMENTATION', 'RUNNING', 'WAITING_FOR_INPUT', 2, ?, ?, ?)").run(runId, task.id, projectId, owner.id, agentId, question, now, now);
  return { task, runId, run: async () => (await db.prepare("SELECT status, control_state, control_version, input_response FROM agent_runs WHERE id = ?").get(runId))! };
}
/** Send the waiting alerts and return the id of the last message. */
async function alertMessage() {
  await dispatcher.tick();
  return telegram.messageId;
}

before(async () => {
  await app.ready();
  const now = new Date().toISOString();
  const insert = "INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)";
  for (const [who, name, role] of [[admin, "Admin", "ADMIN"], [owner, "Owner", "MEMBER"], [outsider, "Outsider", "MEMBER"]] as const) await db.prepare(insert).run(who.id, `${who.id}@example.com`, name, "HUMAN", role, now);
  await db.prepare(insert).run(agentId, `${agentId}@example.com`, "Agent", "AGENT", "MEMBER", now);
  const { project } = await call("POST", "/projects", owner, { name: "Alerts", key: "ALR", description: "" });
  projectId = project.id;
  await call("PATCH", `/projects/${projectId}`, owner, { availableStatuses: ["TODO", "IN_PROGRESS", "APPROVED", "PENDING_DECISION", "CANCELLED", "DONE"], defaultStatus: "TODO" });
  await call("POST", `/projects/${projectId}/members`, owner, { userId: agentId });
  await db.prepare("UPDATE users SET webhook_url = 'https://agent.example/hook', webhook_secret_ciphertext = 'secret' WHERE id = ?").run(agentId);
});

beforeEach(async () => {
  for (const table of ["alert_deliveries", "alert_subscriptions", "alert_channels", "tasks"]) await db.prepare(`DELETE FROM ${table}`).run();
  await db.prepare("DELETE FROM alert_readers").run();
  Object.assign(telegram, { calls: [], updates: [], sendReplies: [], readReplies: [] });
  reader = newReader();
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

test("pressing Start connects in the background, once, only in a private chat, and only before the code expires", async () => {
  await configure();
  const newCode = async (who: Person) => new URL((await call("POST", "/alerts/link", who)).url).searchParams.get("start")!;
  const connected = async (who: Person) => (await call("GET", "/alerts", who)).alerts.connected as boolean;
  const code = await newCode(owner);
  assert.equal(await say(-100, `/start ${code}`, undefined, "group"), "", "groups are ignored");
  assert.match(await say(42, "/start"), /open TaskForge, go to Settings > Alerts/);
  assert.match(await say(42, "/start not-the-code"), /already used or has expired.*Settings > Alerts/);
  assert.match(await say(42, "/start two codes"), /Settings > Alerts/);
  assert.match(await say(42, "hello"), /not connected.*Settings > Alerts/);
  assert.match(await say(42, "yes", 7), /not connected/);
  await db.prepare("UPDATE alert_subscriptions SET link_expires_at = '2020-01-01T00:00:00.000Z'").run();
  assert.match(await say(42, `/start ${code}`), /has expired/);
  assert.equal(await connected(owner), false);

  const ownerCode = await newCode(owner);
  await newCode(outsider);
  assert.match(await say(77, `/start ${ownerCode}`), /^Connected to TaskForge as Owner\./);
  assert.equal(telegram.sent().at(-1)!.body.chat_id, "77");
  assert.deepEqual([await connected(owner), await connected(outsider)], [true, false]);
  assert.match(await say(78, `/start ${ownerCode}`), /already used/);
  assert.match(await say(77, `/start ${ownerCode}`), /already connected/);
  assert.match(await say(77, "/start"), /already connected/);
  assert.match(await say(77, "hello"), /reply to the alert/);
  assert.equal((await db.prepare("SELECT destination FROM alert_subscriptions WHERE user_id = ?").get(owner.id))?.destination, "77");

  const lateCode = await newCode(outsider);
  await db.prepare("UPDATE users SET deactivated_at = ? WHERE id = ?").run(new Date().toISOString(), outsider.id);
  assert.match(await say(79, `/start ${lateCode}`), /nothing was connected/, "a deactivated person cannot connect");
  await db.prepare("UPDATE users SET deactivated_at = NULL WHERE id = ?").run(outsider.id);
});

test("a reply to a question alert answers the agent as that person, once", async () => {
  await configure();
  await connect(owner, 501);
  const { task, runId, run } = await ask("Region");
  const alert = await alertMessage();
  const text = String(telegram.sent().at(-1)!.body.text);
  assert.match(text, /reply to this message with your answer/);
  assert.ok(text.includes(`task=ALR-${task.number}`) && !text.includes("hunter2"));

  assert.match(await say(501, undefined, alert), /Only text answers/);
  assert.match(await say(501, "x".repeat(4001), alert), /too long/);
  assert.match(await say(501, "Use it", alert + 500), /not waiting for an answer/);
  assert.equal((await run()).control_state, "WAITING_FOR_INPUT");

  const response = await say(501, "Use eu-west-1, password=hunter2-answer", alert);
  assert.match(response, new RegExp(`Your answer to ALR-${task.number} was sent`));
  assert.deepEqual({ ...(await run()) }, { status: "PENDING", control_state: "ACTIVE", control_version: 3, input_response: "Use eu-west-1, password=[REDACTED]" });
  assert.deepEqual((await db.prepare("SELECT actor_id, action FROM agent_run_interventions WHERE run_id = ?").all(runId)).map((row) => ({ ...row })), [{ actor_id: owner.id, action: "ANSWER" }]);
  assert.equal((await db.prepare("SELECT actor_id FROM activity WHERE task_id = ? AND action = 'agent_run.intervention'").get(task.id))?.actor_id, owner.id);

  assert.match(await say(501, "Use us-east-1", alert), /already answered.*Nothing was changed/);
  // The same agent asks again: the old alert must not answer the new question.
  await db.prepare("UPDATE agent_runs SET status = 'RUNNING', control_state = 'WAITING_FOR_INPUT', control_version = 5, input_response = NULL WHERE id = ?").run(runId);
  assert.match(await say(501, "Late answer", alert), /already answered.*Nothing was changed/);
  assert.equal((await run()).input_response, null);
  assert.match(await say(501, "New answer", await alertMessage()), /was sent/);
  assert.ok(!JSON.stringify([logs, telegram.sent().map((entry) => entry.body.text)]).includes("hunter2"));
});

test("an answer counts only from the connected private chat of someone who may still answer", async () => {
  await configure();
  await connect(owner, 501);
  await connect(outsider, 601);
  const { run } = await ask("Who may answer");
  const alert = await alertMessage();
  assert.match(await say(601, "From another chat", alert), /not waiting for an answer/);
  assert.equal(await say(501, "From a group", alert, "group"), "");

  await db.prepare("UPDATE projects SET owner_id = ? WHERE id = ?").run(admin.id, projectId);
  assert.match(await say(501, "No longer the owner", alert), /no longer waiting for you/);
  await db.prepare("UPDATE projects SET owner_id = ? WHERE id = ?").run(owner.id, projectId);

  await db.prepare("UPDATE users SET deactivated_at = ? WHERE id = ?").run(new Date().toISOString(), owner.id);
  assert.match(await say(501, "Deactivated", alert), /not connected/);
  await db.prepare("UPDATE users SET deactivated_at = NULL WHERE id = ?").run(owner.id);

  await connect(owner, 502);
  assert.match(await say(501, "From the old chat", alert), /not connected/);
  await db.prepare("UPDATE alert_subscriptions SET destination = '501' WHERE user_id = ?").run(outsider.id);
  assert.match(await say(501, "Someone else now uses the old chat", alert), /no longer connected to this chat/);
  assert.equal((await run()).control_state, "WAITING_FOR_INPUT");
});

test("plans, merges and other alerts cannot be answered from the chat", async () => {
  await configure();
  await connect(owner, 501);
  const merge = await newTask("Merge", "APPROVED");
  assert.match(await say(501, "merge it", await alertMessage()), /decided in TaskForge/);
  await setStatus(merge.id, "DONE");
  await newTask("Decision");
  assert.match(await say(501, "option A", await alertMessage()), /cannot be answered from the chat/);
});

for (const change of ["disconnect", "replace", "expire"] as const) {
  test(`Start cannot connect after a concurrent link change: ${change}`, async (t) => {
    await configure();
    const { InboxApplicationService } = await import("../src/application/inbox-service.js");
    const original = InboxApplicationService.prototype.list;
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    t.mock.method(InboxApplicationService.prototype, "list", async function (this: InstanceType<typeof InboxApplicationService>, ...args: Parameters<typeof original>) {
      paused.resolve();
      await resume.promise;
      return original.apply(this, args);
    });
    const code = async () => new URL((await call("POST", "/alerts/link", owner)).url).searchParams.get("start");
    const pending = say(501, `/start ${await code()}`);
    await paused.promise;
    let replacement;
    try {
      if (change === "disconnect") await call("DELETE", "/alerts/link", owner);
      else if (change === "replace") replacement = await code();
      else clock += 16 * 60_000;
    } finally { resume.resolve(); }
    assert.match(await pending, /has expired.*nothing was connected/);
    assert.equal((await call("GET", "/alerts", owner)).alerts.connected, false);
    if (replacement) assert.match(await say(502, `/start ${replacement}`), /^Connected/);
  });
}

async function setupRunLimit() {
  await configure();
  await connect(owner, 501);
  await db.prepare("UPDATE projects SET management_policy = ? WHERE id = ?").run(JSON.stringify({ managerAgentId: randomUUID(), implementerAgentId: randomUUID(), reviewerAgentId: randomUUID(), maxActiveTasks: 1 }), projectId);
  const phaseId = String((await db.prepare("SELECT id FROM phases WHERE project_id = ? AND is_active = 1").get(projectId))!.id);
  const request = async (title: string) => {
    const task = await newTask(title, "IN_PROGRESS");
    await db.prepare("UPDATE tasks SET phase_id = ? WHERE id = ?").run(phaseId, task.id);
    await db.prepare("INSERT INTO task_holds (task_id, id, kind, reason, request, held_at) VALUES (?, ?, 'RUN_LIMIT', 'hunter2-reason', ?, ?)").run(task.id, randomUUID(), JSON.stringify({ runCount: 6, runLimit: 6, fixRounds: 2, nextKind: "FIX", findings: ["hunter2-finding"] }), new Date().toISOString());
    const alert = await alertMessage();
    return { task, alert, hold: async () => (await db.prepare("SELECT stopped_at, released_at FROM task_holds WHERE task_id = ?").get(task.id))!, grants: () => db.prepare("SELECT actor_id, additional_runs FROM agent_cycle_grants WHERE task_id = ?").all(task.id) };
  };
  return request;
}

test("a slow callback does not delay Start in another chat", async (t) => {
  const request = await setupRunLimit();
  const allowed = await request("Slow callback");
  const code = new URL((await call("POST", "/alerts/link", outsider)).url).searchParams.get("start");
  const resume = Promise.withResolvers<void>();
  const start = clock;
  t.mock.method(channel, "confirmAction", async () => { await resume.promise; clock += 8_000; });
  t.mock.method(channel, "removeActions", async () => { clock += 8_000; });
  telegram.updates.push(
    { update_id: updateId++, callback_query: { id: "slow", data: "runs:allow", from: from(501), message: { message_id: allowed.alert, chat: { id: 501, type: "private" } } } },
    { update_id: updateId++, message: { message_id: 99, text: `/start ${code}`, chat: { id: 601, type: "private" }, from: from(601) } },
  );
  try {
    await reader.tick();
    assert.ok(clock - start < 15_000);
    assert.ok(telegram.sent().some(({ body }) => String(body.chat_id) === "601" && /^Connected/.test(String(body.text))));
    assert.equal((await allowed.grants()).length, 1);
  } finally {
    resume.resolve();
    await reader.stop();
    await db.prepare("UPDATE projects SET management_policy = NULL WHERE id = ?").run(projectId);
  }
  assert.equal(clock - start, 16_000);
});

test("a run-limit request is answered with buttons, once", async () => {
  const request = await setupRunLimit();
  const allowed = await request("Allow");
  const { body } = telegram.sent().at(-1)!;
  assert.doesNotMatch(String(body.text), /hunter2/);
  assert.deepEqual((body.reply_markup as { inline_keyboard: unknown }).inline_keyboard, [[{ text: "Allow 2 more runs", callback_data: "runs:allow" }, { text: "Stop here", callback_data: "runs:stop" }]]);
  assert.match(await say(501, "yes", allowed.alert), /Use the buttons/);
  assert.match(await press(501, allowed.alert, "runs:everything"), /Use the buttons/);
  assert.match(await press(601, allowed.alert, "runs:allow"), /not connected/);
  assert.equal(await press(501, allowed.alert, "runs:allow", "group"), "");
  assert.equal((await allowed.grants()).length, 0);

  telegram.calls = [];
  assert.match(await press(501, allowed.alert, "runs:allow"), new RegExp(`Allowed 2 more runs for ALR-${allowed.task.number}`));
  assert.deepEqual(telegram.calls.filter(({ method }) => method !== "getUpdates").map(({ method }) => method), ["answerCallbackQuery", "editMessageReplyMarkup", "sendMessage"]);
  assert.match(await press(501, allowed.alert, "runs:allow"), /already answered/);
  assert.match(await press(501, allowed.alert, "runs:stop"), /already answered/);
  assert.deepEqual((await allowed.grants()).map((row) => ({ ...row })), [{ actor_id: owner.id, additional_runs: 2 }]);
  assert.equal((await allowed.hold()).stopped_at, null);

  const stopped = await request("Stop");
  assert.match(await press(501, stopped.alert, "runs:stop"), /Stopped ALR-/);
  assert.match(await press(501, stopped.alert, "runs:allow"), /already answered/);
  assert.ok((await stopped.hold()).stopped_at);
  assert.equal((await stopped.grants()).length, 0);
  await db.prepare("UPDATE projects SET management_policy = NULL WHERE id = ?").run(projectId);
});

test("one server reads at a time, another takes over, and handled messages are dropped", async () => {
  await configure();
  const other = newReader();
  const reads = () => telegram.calls.filter(({ method }) => method === "getUpdates").length;
  await reader.tick();
  assert.equal(reads(), 1);
  await other.tick();
  assert.equal(reads(), 1, "the lease keeps a second server from reading");
  assert.match(await say(42, "/start"), /alert bot/);
  assert.deepEqual(telegram.updates, [], "Telegram was told to drop the handled message");

  clock += 61_000;
  await other.tick();
  const taken = reads();
  await reader.tick();
  assert.equal(reads(), taken, "the first server lost its lease");
  await other.stop();
  await reader.tick();
  assert.equal(reads(), taken + 1, "a server that stops hands over at once");
});

test("reading problems are shown without the token, retried more slowly, and never repeat an answer", async () => {
  await configure();
  const reads = () => telegram.calls.filter(({ method }) => method === "getUpdates").length;
  const readError = async () => (await call("GET", "/alerts", owner)).alerts.readError as string | null;
  telegram.readReplies = [new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/getUpdates`), { status: 409, body: { ok: false, description: TOKEN } }];
  await reader.tick();
  assert.equal(await readError(), "Could not reach Telegram");
  await reader.tick();
  assert.equal(reads(), 1, "waits before trying again");
  clock += 3_000;
  await reader.tick();
  assert.match((await readError())!, /Another app is reading/);
  await configure();
  await reader.tick();
  assert.equal(reads(), 3, "a newly saved bot is tried at once");
  assert.equal(await readError(), null);

  // The response is lost, and Telegram hands out the same message again.
  await connect(owner, 501);
  const { run } = await ask("Lost response");
  const alert = await alertMessage();
  telegram.sendReplies.push(new Error(`failed for ${TOKEN}`));
  await say(501, "First", alert);
  assert.equal((await run()).input_response, "First");
  assert.match(await say(501, "First", alert), /already answered/);
  assert.equal((await run()).control_version, 3);
  assert.ok(logs.length > 0);
  const stored = await db.prepare("SELECT * FROM alert_readers").all();
  assert.ok(!JSON.stringify([logs, stored, telegram.sent().map((entry) => entry.body)]).includes(TOKEN));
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

type PhaseItem = { id: string; type: string; phase: Record<string, unknown> & { nextPhase: { id: string; number: number; openTasks: number } | null } };
const phaseItems = async (who: Person | { headers: { authorization: string } } = owner) => ((await call("GET", "/inbox", who)).items as PhaseItem[]).filter((item) => item.type === "PHASE_COMPLETE");
const phases = async () => (await call("GET", `/projects/${projectId}/phases`, owner)).phases as Array<{ id: string; number: number; isActive: boolean }>;
/** Leave Phase 1 as the project's only phase, and active. */
async function resetPhases() {
  await db.prepare("DELETE FROM phases WHERE project_id = ? AND number > 1").run(projectId);
  await db.prepare("UPDATE phases SET is_active = 1 WHERE project_id = ?").run(projectId);
}

test("finishing the last task of the active phase sends one summary, and finishing it again sends another", async () => {
  await resetPhases();
  await configure();
  await connect(owner, 501);
  await dispatcher.tick();
  assert.deepEqual(await phaseItems(), [], "an empty phase is not complete");

  const shipped = await newTask("Shipped", "IN_PROGRESS");
  const dropped = await newTask("Dropped", "TODO");
  await setStatus(shipped.id, "DONE");
  await dispatcher.tick();
  assert.deepEqual(await phaseItems(), []);
  await setStatus(dropped.id, "CANCELLED");
  await dispatcher.tick();
  await dispatcher.tick();
  const [first] = await phaseItems();
  assert.equal(telegram.sent().length, 1);
  const message = String(telegram.sent()[0]!.body.text);
  assert.match(message, /^Phase complete/);
  assert.match(message, /ALR Phase 1: /);
  assert.match(message, /1 task shipped, 1 cancelled/);
  assert.match(message, /Tokens: unknown\nCost: unknown/);
  assert.ok(message.endsWith("http://192.168.0.10:5173/?view=inbox"));
  const [delivery] = await deliveries();
  assert.deepEqual([delivery!.itemType, delivery!.projectKey, delivery!.taskNumber, delivery!.phaseNumber, delivery!.status], ["PHASE_COMPLETE", "ALR", null, 1, "DELIVERED"]);

  await call("PATCH", `/tasks/${shipped.id}`, owner, { title: "Shipped and renamed" });
  assert.equal((await phaseItems())[0]!.id, first!.id, "editing finished work is not a new completion");

  await setStatus(shipped.id, "TODO");
  assert.deepEqual(await phaseItems(), []);
  // The dispatcher may not look between the two changes; it is a new completion anyway.
  await setStatus(shipped.id, "DONE");
  const [second] = await phaseItems();
  assert.notEqual(second!.id, first!.id);
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 2);

  const extra = await newTask("One more thing", "TODO");
  assert.deepEqual(await phaseItems(), []);
  await call("DELETE", `/tasks/${extra.id}`, owner);
  await dispatcher.tick();
  assert.equal(telegram.sent().length, 3, "new work that is finished or removed ends in a new completion");
  const completed = await phaseItems();
  assert.match(await say(501, "Start next phase", telegram.messageId), /cannot be answered from the chat/);
  assert.deepEqual(await phaseItems(), completed);
});

test("moving tasks between phases starts a new completion only when unfinished work arrives", async () => {
  await resetPhases();
  const [active] = await phases();
  await call("POST", `/projects/${projectId}/phases`, owner, { number: 2, goal: "Later" });
  const later = (await phases()).find((phase) => phase.number === 2)!;
  await newTask("Done here", "DONE");
  const [first] = await phaseItems();
  const moved = (await call("POST", `/projects/${projectId}/tasks`, owner, { title: "From later", status: "DONE", phaseId: later.id })).task;
  await call("PATCH", `/tasks/${moved.id}`, owner, { phaseId: active!.id });
  assert.equal((await phaseItems())[0]!.id, first!.id);
  await call("POST", `/projects/${projectId}/tasks`, owner, { title: "Open later", status: "TODO", phaseId: later.id });
  await call("DELETE", `/phases/${later.id}`, owner, { taskAction: "move", targetPhaseId: active!.id });
  assert.deepEqual(await phaseItems(), []);
  const open = (await call("GET", `/projects/${projectId}/tasks?status=TODO`, owner)).tasks[0];
  await setStatus(open.id, "DONE");
  assert.notEqual((await phaseItems())[0]!.id, first!.id);
});

test("the summary counts work and never shows unreported usage as zero", async () => {
  await resetPhases();
  const now = new Date().toISOString();
  const run = async (taskId: string, attempts = 1, status = "SUCCEEDED") => {
    const id = randomUUID();
    await db.prepare("INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, kind, status, control_state, attempt_count, created_at, updated_at) VALUES (?, ?, ?, ?, 'IMPLEMENTATION', ?, 'ACTIVE', ?, ?, ?)").run(id, taskId, projectId, owner.id, status, attempts, now, now);
    return id;
  };
  const usage = (runId: string, taskId: string, tokens: number | null, cost: number | null) => db.prepare("INSERT INTO agent_usage_events (id, run_id, task_id, project_id, event_id, provider, model, input_tokens, output_tokens, cost_micros, tool_calls, runtime_ms, created_at, tokens_reported, cost_reported) VALUES (?, ?, ?, ?, ?, 'p', 'm', ?, 0, ?, 0, 5, ?, ?, ?)")
    .run(randomUUID(), runId, taskId, projectId, randomUUID(), tokens ?? 0, cost ?? 0, now, tokens === null ? 0 : 1, cost === null ? 0 : 1);
  const one = await newTask("One", "DONE");
  const two = await newTask("Two", "DONE");
  await newTask("Three", "CANCELLED");
  // Both tasks were delivered by the same pull request.
  await db.prepare("UPDATE tasks SET pull_request_url = 'https://git.example/pull/1', pull_request_state = 'MERGED' WHERE id IN (?, ?)").run(one.id, two.id);
  const firstRun = await run(one.id);
  const secondRun = await run(two.id);
  await run(two.id, 0, "CANCELLED");
  await usage(firstRun, one.id, 1200, null);
  await usage(secondRun, two.id, null, null);
  const summary = async () => { const { nextPhase: _next, id: _id, goal: _goal, ...rest } = (await phaseItems())[0]!.phase; return rest; };
  const counts = { number: 1, shippedTasks: 2, cancelledTasks: 1, pullRequests: 1, mergedPullRequests: 1, agentRuns: 2, managed: false };
  assert.deepEqual(await summary(), { ...counts, totalTokens: 1200, tokenRuns: 1, costMicros: null, costRuns: 0 });
  await usage(secondRun, two.id, 300, 0);
  // The second run's first attempt reported nothing, so its totals are still incomplete.
  assert.deepEqual(await summary(), { ...counts, totalTokens: 1500, tokenRuns: 1, costMicros: 0, costRuns: 0 });
});

test("only the owner or an administrator can start the next phase, and only once", async () => {
  await resetPhases();
  // An earlier test may have added this member already.
  await app.inject({ method: "POST", url: `/api/projects/${projectId}/members`, headers: owner.headers, payload: { userId: outsider.id } });
  const finished = (await phases())[0]!;
  const make = async (number: number, who: Person = owner) => (await call("POST", `/projects/${projectId}/phases`, who, { number, goal: `Goal ${number}` })).phase as { id: string };
  const done = await newTask("Done", "DONE");
  assert.equal((await phaseItems())[0]!.phase.nextPhase, null);
  const already = await make(2);
  await call("POST", `/projects/${projectId}/tasks`, owner, { title: "Old", status: "DONE", phaseId: already.id });
  const next = await make(3, outsider);
  await make(4);
  await call("POST", `/projects/${projectId}/tasks`, owner, { title: "Ahead", status: "TODO", phaseId: next.id });
  assert.deepEqual((await phaseItems())[0]!.phase.nextPhase, { id: next.id, number: 3, goal: "Goal 3", openTasks: 1 }, "finished phases are skipped");
  assert.equal((await phaseItems(admin)).length, 1);
  assert.deepEqual(await phaseItems(outsider), []);
  assert.deepEqual(await phaseItems({ headers: agent }), []);
  assert.equal((await phases()).find((phase) => phase.isActive)!.id, finished.id, "nothing starts by itself");

  const start = { isActive: true, afterPhaseId: finished.id };
  for (const who of [outsider, { headers: agent }]) {
    await call("PATCH", `/phases/${next.id}`, who, start, 403);
    await call("POST", `/projects/${projectId}/phases`, who, { number: 9, goal: "Sneak", isActive: true }, 403);
    await call("DELETE", `/phases/${finished.id}`, who, { taskAction: "delete" }, 403);
  }
  await call("PATCH", `/tasks/${done.id}`, owner, { phaseId: next.id });
  assert.deepEqual(await phaseItems(), []);
  await call("PATCH", `/phases/${next.id}`, owner, start, 409);
  assert.equal((await phases()).find((phase) => phase.isActive)!.id, finished.id);
  await call("PATCH", `/tasks/${done.id}`, owner, { phaseId: finished.id });
  await setStatus(done.id, "TODO");
  await call("PATCH", `/phases/${next.id}`, owner, start, 409);
  await setStatus(done.id, "DONE");
  await call("PATCH", `/phases/${next.id}`, owner, start);
  await call("PATCH", `/phases/${next.id}`, admin, start);
  assert.deepEqual(await phaseItems(), []);
  await call("PATCH", `/phases/${already.id}`, admin, start, 409);
  assert.equal((await phases()).find((phase) => phase.isActive)!.id, next.id);
  await call("PATCH", `/phases/${finished.id}`, admin, { isActive: true });
  assert.equal((await phases()).find((phase) => phase.isActive)!.id, finished.id);
});

test("Telegram pause and resume require a fresh confirmation from the connected owner", async () => {
  await configure();
  await connect(owner, 501);
  await connect(outsider, 601);
  const state = () => call("GET", `/agent-work/${projectId}`, owner);
  assert.match(await say(501, "/pause workspace maintenance"), /administrator/);
  assert.match(await say(601, "/pause ALR maintenance"), /owner/);
  const prompt = await say(501, "/pause ALR --now maintenance");
  const command = prompt.match(/\/confirm \w+/)?.[0];
  assert.ok(command, prompt);
  assert.equal((await state()).length, 0);
  await say(601, command);
  assert.equal((await state()).length, 0);
  await say(501, command);
  const [pause] = await state();
  assert.equal(pause.reason, "maintenance");
  assert.equal(pause.stopNow, true);
  assert.equal(pause.actor, "Owner");
  const resume = (await say(501, "/resume ALR fixed")).match(/\/confirm \w+/)?.[0];
  assert.ok(resume);
  await say(501, resume);
  await say(501, command);
  assert.equal((await state()).length, 0);
});
