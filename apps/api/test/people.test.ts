import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { useIsolatedDatabase } from "./support/isolated-database.js";

const testDir = mkdtempSync(path.join(tmpdir(), "taskforge-people-"));
const dropDatabase = await useIsolatedDatabase(testDir);
Object.assign(process.env, { ATTACHMENTS_PATH: path.join(testDir, "attachments"), JWT_SECRET: "test-secret-at-least-long-enough", TEST: "1", SENSITIVE_RATE_LIMIT: "25", LOGIN_RATE_LIMIT_IP: "6", LOGIN_RATE_LIMIT_ACCOUNT: "4" });

const { db } = await import("../src/db/database.js");
const { buildApp } = await import("../src/app.js");
const { saveAdministrator } = await import("../src/db/administrators.js");

const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "a different long password";
let app: Awaited<ReturnType<typeof buildApp>>;
let admin = "";
let adminId = "";

type Method = "GET" | "POST" | "PATCH" | "DELETE";
async function call(method: Method, url: string, token: string | null, payload?: Record<string, unknown>, expected = 200) {
  const response = await app.inject({ method, url: `/api${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload ? { payload } : {}) });
  assert.equal(response.statusCode, expected, `${method} ${url}: ${response.body}`);
  return response.body ? response.json() : null;
}
const login = async (email: string, password = PASSWORD, expected = 200) => (await call("POST", "/auth/login", null, { email, password }, expected)).token as string;
const signedIn = async (token: string) => (await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } })).statusCode === 200;
const invite = (email: string, role = "MEMBER", token = admin, expected = 201) => call("POST", "/people/invites", token, { email, role }, expected);
const accept = (token: string, password = PASSWORD, expected = 200, name: string | undefined = "Dana Levi") => call("POST", "/auth/links/accept", null, { token, password, ...(name ? { name } : {}) }, expected);
const join = async (role = "MEMBER") => {
  const email = `${randomUUID()}@example.com`;
  const result = await accept((await invite(email, role)).token);
  return { id: result.user.id as string, email, token: result.token as string };
};
const audit = async (action: string) => (await db.prepare("SELECT outcome, account, user_id FROM security_audit_events WHERE action = ? ORDER BY created_at DESC, id").all(action)) as Array<{ outcome: string; account: string | null; user_id: string | null }>;

before(async () => {
  await saveAdministrator({ email: "admin@example.com", password: PASSWORD, name: "Admin" });
  adminId = ((await db.prepare("SELECT id FROM users WHERE email = 'admin@example.com'").get()) as { id: string }).id;
});
// A new app has fresh rate limits.
beforeEach(async () => { await app?.close(); app = await buildApp(); await app.ready(); admin = await login("admin@example.com"); });
after(async () => { await app.close(); await db.close(); await dropDatabase(); rmSync(testDir, { recursive: true, force: true }); });

test("an invited person sets a password, signs in, and joins a project", async () => {
  const created = await invite("Dana@Example.com");
  assert.equal(created.path, `/#invite=${created.token}`, "the secret stays in the fragment, which browsers never send to a server");
  assert.deepEqual([created.link.kind, created.link.email, created.link.role], ["INVITE", "dana@example.com", "MEMBER"]);
  assert.deepEqual(await call("POST", "/auth/links/check", null, { token: created.token }), { kind: "INVITE", email: "dana@example.com", name: null });

  await accept(created.token, PASSWORD, 400, "");
  await accept(created.token, "too short", 400);
  await accept(created.token, "é".repeat(40), 400);
  const accepted = await accept(created.token);
  assert.deepEqual([accepted.user.name, accepted.user.role, accepted.user.kind], ["Dana Levi", "MEMBER", "HUMAN"]);
  assert.ok(await signedIn(accepted.token));
  const token = await login("dana@example.com");

  const { project } = await call("POST", "/projects", admin, { name: "Launch", key: "LCH", description: "" }, 201);
  await call("GET", `/projects/${project.id}`, token, undefined, 403);
  await call("POST", `/projects/${project.id}/members`, admin, { userId: accepted.user.id }, 204);
  await call("GET", `/projects/${project.id}`, token);
});

test("sign-in responses never contain the password hash", async () => {
  const response = await call("POST", "/auth/login", null, { email: "admin@example.com", password: PASSWORD });
  assert.doesNotMatch(JSON.stringify(response), /passwordHash|\$2[aby]\$|sessionVersion/);
  assert.doesNotMatch(JSON.stringify(await call("GET", "/users", admin)), /passwordHash|\$2[aby]\$|sessionVersion/);
});

test("links work once, expire, can be revoked, and are stored only as hashes", async () => {
  const { token, link } = await invite("once@example.com");
  const rows = await db.prepare("SELECT * FROM account_links WHERE id = ?").all(link.id);
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.equal((rows[0] as { token_hash: string }).token_hash, createHash("sha256").update(token).digest("hex"));
  assert.ok(!JSON.stringify(await call("GET", "/people/links", admin)).includes(token));

  const results = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: "/api/auth/links/accept", payload: { token, password: PASSWORD, name: "Dana" } })));
  assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 400], "two uses at the same time create one account");
  await call("POST", "/auth/links/check", null, { token }, 400);

  const expired = await invite("late@example.com");
  await db.prepare("UPDATE account_links SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), expired.link.id);
  await accept(expired.token, PASSWORD, 400);

  const revoked = await invite("gone@example.com");
  await call("DELETE", `/people/links/${revoked.link.id}`, admin, undefined, 204);
  await accept(revoked.token, PASSWORD, 400);
  await call("DELETE", `/people/links/${revoked.link.id}`, admin, undefined, 404);

  const first = await invite("again@example.com");
  const second = await invite("again@example.com");
  await call("POST", "/auth/links/check", null, { token: first.token }, 400);
  await call("POST", "/auth/links/check", null, { token: second.token });
  const pending = (await call("GET", "/people/links", admin)).links as Array<{ email: string }>;
  assert.deepEqual(pending.map((item) => item.email).filter((email) => !email.includes("-")), ["again@example.com"]);
  await invite("admin@example.com", "MEMBER", admin, 409);
});

test("changing a password ends other sessions and keeps this one", async () => {
  const person = await join();
  const other = await login(person.email);
  const { token: link } = await call("POST", `/people/${person.id}/reset-link`, admin, undefined, 201);
  await call("POST", "/auth/password", person.token, { currentPassword: "not my password", newPassword: NEW_PASSWORD }, 400);
  assert.ok(await signedIn(other));

  const changed = await call("POST", "/auth/password", person.token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
  assert.deepEqual([await signedIn(person.token), await signedIn(other), await signedIn(changed.token)], [false, false, true]);
  await login(person.email, PASSWORD, 401);
  await login(person.email, NEW_PASSWORD);
  await call("POST", "/auth/links/check", null, { token: link }, 400);
});

test("a reset link sets a new password, ends sessions, and revokes personal API tokens", async () => {
  const person = await join();
  const api = (await call("POST", `/users/${person.id}/tokens`, person.token, { name: "Script", expiresInDays: null }, 201)).token as string;
  assert.ok(await signedIn(api));
  const { token, path: link } = await call("POST", `/people/${person.id}/reset-link`, admin, undefined, 201);
  assert.equal(link, `/#reset=${token}`);
  assert.deepEqual(await call("POST", "/auth/links/check", null, { token }), { kind: "RESET", email: person.email, name: "Dana Levi" });
  assert.ok(await signedIn(person.token), "creating a link changes nothing until it is used");

  const reset = await accept(token, NEW_PASSWORD, 200, "");
  assert.deepEqual([await signedIn(person.token), await signedIn(api), await signedIn(reset.token)], [false, false, true]);
  await login(person.email, NEW_PASSWORD);
});

test("the administrator command also ends existing sessions", async () => {
  await saveAdministrator({ email: "admin@example.com", password: PASSWORD, name: "Admin" });
  assert.equal(await signedIn(admin), false);
});

test("deactivating a person ends their access and keeps their history", async () => {
  const person = await join();
  const api = (await call("POST", `/users/${person.id}/tokens`, person.token, { name: "Script", expiresInDays: null }, 201)).token as string;
  const { project } = await call("POST", "/projects", admin, { name: "History", key: "HIS", description: "" }, 201);
  await call("POST", `/projects/${project.id}/members`, admin, { userId: person.id }, 204);
  const { task } = await call("POST", `/projects/${project.id}/tasks`, person.token, { title: "Written by Dana", assigneeId: person.id }, 201);
  const { token: link } = await call("POST", `/people/${person.id}/reset-link`, admin, undefined, 201);

  const { user } = await call("POST", `/people/${person.id}/deactivate`, admin);
  assert.ok(user.deactivatedAt);
  assert.deepEqual([await signedIn(person.token), await signedIn(api)], [false, false]);
  await login(person.email, PASSWORD, 401);
  await accept(link, NEW_PASSWORD, 400);
  await call("POST", `/people/${person.id}/reset-link`, admin, undefined, 400);

  const kept = (await call("GET", `/tasks/${task.id}`, admin)).task;
  assert.deepEqual([kept.creator?.name ?? kept.creatorId, kept.assigneeId], [kept.creator ? "Dana Levi" : person.id, person.id]);
  await call("PATCH", `/tasks/${task.id}`, admin, { title: "Still editable", assigneeId: person.id });
  await call("POST", `/projects/${project.id}/tasks`, admin, { title: "New work", assigneeId: person.id }, 400);
  const { project: second } = await call("POST", "/projects", admin, { name: "Second", key: "SEC", description: "" }, 201);
  await call("POST", `/projects/${second.id}/members`, admin, { userId: person.id }, 400);

  await call("POST", `/projects/${project.id}/automations`, admin, { name: "Hand to Dana", trigger: "TASK_CREATED", actorType: "ANY", conditions: [], actions: [{ field: "assigneeId", valueType: "static", value: person.id }] }, 201);
  const automated = (await call("POST", `/projects/${project.id}/tasks`, admin, { title: "Automated" }, 201)).task;
  assert.equal(automated.assigneeId, null, "a rule does not hand new work to a deactivated person");

  await call("POST", `/people/${person.id}/reactivate`, admin);
  assert.deepEqual([await signedIn(person.token), await signedIn(api)], [false, false], "old sessions stay ended");
  await login(person.email);
});

test("a deactivated administrator's unused links stop working", async () => {
  const second = await join("ADMIN");
  const pending = await invite("backdoor@example.com", "ADMIN", second.token);
  await call("POST", `/people/${second.id}/deactivate`, admin);
  await accept(pending.token, PASSWORD, 400);
});

test("the last active administrator cannot be deactivated", async () => {
  await call("POST", `/people/${adminId}/deactivate`, admin, undefined, 409);
  const second = await join("ADMIN");
  const [first, other] = await Promise.all([
    app.inject({ method: "POST", url: `/api/people/${second.id}/deactivate`, headers: { authorization: `Bearer ${admin}` } }),
    app.inject({ method: "POST", url: `/api/people/${adminId}/deactivate`, headers: { authorization: `Bearer ${second.token}` } }),
  ]);
  assert.equal([first, other].filter((response) => response.statusCode === 200).length, 1, `${first.body} ${other.body}`);
  const active = await db.prepare("SELECT id FROM users WHERE kind = 'HUMAN' AND role = 'ADMIN' AND deactivated_at IS NULL").all();
  assert.equal(active.length, 1);
  // The recovery command brings the original administrator back for the next test.
  await saveAdministrator({ email: "admin@example.com", password: PASSWORD, name: "Admin" });
  await db.prepare("UPDATE users SET deactivated_at = ? WHERE id = ?").run(new Date().toISOString(), second.id);
});

test("only signed-in administrators manage people", async () => {
  const person = await join();
  const agent = (await call("POST", "/users/agents", admin, { name: "Helper" }, 201)).user;
  const limited = (await call("POST", `/users/${adminId}/tokens`, admin, { name: "Read only", expiresInDays: null, permissions: ["task:read"] }, 201)).token as string;
  for (const token of [person.token, limited]) {
    await invite("sneaky@example.com", "ADMIN", token, 403);
    await call("GET", "/people/links", token, undefined, 403);
    await call("POST", `/people/${adminId}/reset-link`, token, undefined, 403);
    await call("POST", `/people/${person.id}/deactivate`, token, undefined, 403);
  }
  await call("GET", "/people/links", null, undefined, 401);
  await call("POST", `/people/${agent.id}/deactivate`, admin, undefined, 400);
  await call("POST", `/people/${agent.id}/reset-link`, admin, undefined, 400);
});

test("account actions are audited without secrets", async () => {
  await db.prepare("DELETE FROM security_audit_events").run();
  const created = await invite("audited@example.com");
  const { user } = await accept(created.token);
  const reset = await call("POST", `/people/${user.id}/reset-link`, admin, undefined, 201);
  await accept(reset.token, NEW_PASSWORD, 200, "");
  await accept(reset.token, NEW_PASSWORD, 400, "");
  await call("POST", "/auth/password", await login("audited@example.com", NEW_PASSWORD), { currentPassword: NEW_PASSWORD, newPassword: PASSWORD });
  await call("POST", `/people/${user.id}/deactivate`, admin);
  await call("POST", `/people/${user.id}/reactivate`, admin);
  await call("DELETE", `/people/links/${(await invite("dropped@example.com")).link.id}`, admin, undefined, 204);
  for (const action of ["reset_link_created", "person_deactivated", "person_reactivated"]) assert.deepEqual(await audit(action), [{ outcome: "success", account: "audited@example.com", user_id: adminId }], action);
  assert.equal((await audit("invite_created")).length, 2);
  assert.equal((await audit("account_link_revoked"))[0]?.account, "dropped@example.com");
  assert.deepEqual((await audit("password_changed")), [{ outcome: "success", account: "audited@example.com", user_id: user.id }]);
  assert.deepEqual((await audit("account_link_used")).map((row) => row.outcome).sort(), ["failure", "success", "success"]);
  const everything = JSON.stringify(await db.prepare("SELECT * FROM security_audit_events").all());
  for (const secret of [created.token, reset.token, PASSWORD, NEW_PASSWORD]) assert.ok(!everything.includes(secret));
});

test("guessing links or passwords and creating many links is rate limited", async () => {
  const person = await join();
  for (let attempt = 0; attempt < 4; attempt += 1) await call("POST", "/auth/password", person.token, { currentPassword: "not my password", newPassword: NEW_PASSWORD }, 400);
  await call("POST", "/auth/password", person.token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, 429);
  for (let attempt = 0; attempt < 6; attempt += 1) await call("POST", "/auth/links/check", null, { token: "x".repeat(43) }, 400);
  await accept("x".repeat(43), PASSWORD, 429);
  let status = 0;
  for (let attempt = 0; attempt < 30 && status !== 429; attempt += 1) status = (await app.inject({ method: "POST", url: "/api/people/invites", headers: { authorization: `Bearer ${admin}` }, payload: { email: `many${attempt}@example.com` } })).statusCode;
  assert.equal(status, 429);
  assert.ok((await audit("invite_created")).some((row) => row.outcome === "throttled"));
});
