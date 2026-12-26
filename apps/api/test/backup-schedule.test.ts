import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { useIsolatedDatabase } from "./support/isolated-database.js";

const testDir = mkdtempSync(path.join(tmpdir(), "taskforge-backup-schedule-"));
const folder = path.join(testDir, "backups");
const dropDatabase = await useIsolatedDatabase(testDir);
Object.assign(process.env, { ATTACHMENTS_PATH: path.join(testDir, "attachments"), JWT_SECRET: "test-secret-at-least-long-enough", TEST: "1", BACKUP_DIR: folder, BACKUP_KEEP: "2" });

const { db } = await import("../src/db/database.js");
const { config } = await import("../src/config.js");
const { buildApp } = await import("../src/app.js");
const { createJwt } = await import("../src/lib/auth.js");
const { createUnitOfWork } = await import("../src/infrastructure/database.js");
const { createBackup, restoreBackup, verifyBackup } = await import("../src/backup.js");
const { BackupScheduler, BackupScheduleApplicationService, BACKUP_LEASE_MS, BACKUP_RETRY_MS } = await import("../src/application/backup-scheduler.js");
const { AlertDispatcher } = await import("../src/application/alert-dispatcher.js");
type AlertChannel = import("../src/application/alert-service.js").AlertChannel;

const DAY = 24 * 60 * 60_000;
const START = Date.parse("2026-12-26T02:00:00.000Z");
let clock = START;
let created = 0;
let failure: Error | null = null;
const logs: unknown[] = [];
const sent: Array<{ destination: string; text: string }> = [];
const channel: AlertChannel = {
  id: "TELEGRAM", identify: async () => ({ accountId: "1", accountName: "bot" }), linkUrl: () => "", read: async () => [],
  confirmAction: async () => undefined, removeActions: async () => undefined,
  send: async (_credential, destination, text) => { sent.push({ destination, text }); return String(sent.length); },
};
const now = () => new Date(clock);
const createArchive = async (outputPath: string) => {
  created += 1;
  if (failure) { await fs.writeFile(outputPath, "half"); throw failure; }
  await createBackup({ outputPath, createdAt: now() });
  await verifyBackup(outputPath);
};
const server = (settings: Partial<ConstructorParameters<typeof BackupScheduler>[1]> = {}, make = createArchive) =>
  new BackupScheduler(createUnitOfWork(db), { directory: folder, keep: 2, includeSecrets: false, ...settings }, { verifyArchive: verifyBackup, createArchive: make, now, logger: { warn: (...entry) => { logs.push(entry); } } });
const app = await buildApp({ alertChannel: channel });
const alerts = new AlertDispatcher(createUnitOfWork(db), channel, () => "credential", { now });

const people = { admin: randomUUID(), second: randomUUID(), former: randomUUID(), member: randomUUID() };
const status = async (id = people.admin, role: "ADMIN" | "MEMBER" = "ADMIN") => app.inject({ url: "/api/backup/schedule", headers: { authorization: `Bearer ${createJwt({ id, kind: "HUMAN", role })}` } });
const schedule = async () => (await status()).json().schedule as Record<string, unknown>;
const files = async () => (await fs.readdir(folder).catch(() => [])).sort();
const notified = async () => (await db.prepare("SELECT user_id FROM notifications WHERE type = 'BACKUP_FAILED'").all()).map((row) => row.user_id);

before(async () => {
  await app.ready();
  const at = new Date().toISOString();
  for (const [name, id] of Object.entries(people)) {
    await db.prepare("INSERT INTO users (id, email, name, password_hash, kind, role, deactivated_at, created_at) VALUES (?, ?, ?, 'stored-password-hash', 'HUMAN', ?, ?, ?)").run(id, `${name}@example.com`, name, name === "member" ? "MEMBER" : "ADMIN", name === "former" ? at : null, at);
  }
  const [project, task, key] = [randomUUID(), randomUUID(), randomUUID()];
  await db.prepare("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES (?, 'BKP', 'Backed up', '', ?, ?, ?)").run(project, people.admin, at, at);
  await db.prepare("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, priority, type, creator_id, position, created_at, updated_at) VALUES (?, ?, 1, 'Task', '', '', 'TODO', 'MEDIUM', 'FEATURE', ?, 0, ?, ?)").run(task, project, people.admin, at, at);
  await db.prepare("INSERT INTO task_attachments (id, task_id, file_name, mime_type, file_size, storage_key, uploaded_by_id, created_at) VALUES (?, ?, 'a.txt', 'text/plain', 4, ?, ?, ?)").run(randomUUID(), task, key, people.admin, at);
  await fs.mkdir(config.attachmentsPath, { recursive: true });
  await fs.writeFile(path.join(config.attachmentsPath, key), "file");
});

beforeEach(async () => {
  for (const table of ["backup_schedule", "scheduled_backup_files", "notifications", "alert_deliveries", "alert_subscriptions", "alert_channels"]) await db.prepare(`DELETE FROM ${table}`).run();
  await fs.rm(folder, { recursive: true, force: true });
  await fs.rm(path.join(testDir, "blocked"), { recursive: true, force: true });
  clock = START; created = 0; failure = null; logs.length = 0; sent.length = 0;
});

after(async () => {
  await app.close();
  await db.close();
  await dropDatabase();
  await fs.rm(testDir, { recursive: true, force: true });
});

test("a daily backup is private, holds attachments but no secrets, and can be restored", async () => {
  const umask = process.umask(0);
  try { await server().tick(); } finally { process.umask(umask); }
  const [name] = await files();
  assert.match(name!, /^taskforge-scheduled-20261226T020000Z-[0-9a-f]{8}\.tar\.gz$/);
  assert.equal((await fs.stat(path.join(folder, name!))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(folder)).mode & 0o777, 0o700);

  const attachmentsPath = path.join(testDir, "restored-attachments");
  const manifest = await verifyBackup(path.join(folder, name!));
  assert.equal(manifest.includeSecrets, false);
  assert.equal(manifest.attachmentKeys.length, 1);
  if (db.dialect === "sqlite") {
    const databasePath = path.join(testDir, "restored.db");
    await restoreBackup({ inputPath: path.join(folder, name!), databasePath, attachmentsPath });
    assert.equal(await fs.readFile(path.join(attachmentsPath, manifest.attachmentKeys[0]!), "utf8"), "file");
    assert.ok(!(await fs.readFile(databasePath)).includes("stored-password-hash"), "removed secrets must not stay in free pages");
  } else {
    // Restores over this file's own database, which holds the same rows.
    await restoreBackup({ inputPath: path.join(folder, name!), attachmentsPath, force: true });
    assert.equal(Number((await db.prepare("SELECT COUNT(*) AS count FROM task_attachments").get())?.count), 1);
  }
});

test("it runs once a day, across restarts and servers", async () => {
  await Promise.all([server().tick(), server().tick(), server().tick()]);
  // On MySQL the very first claims can collide; the next check settles it.
  await server().tick();
  assert.equal(created, 1);
  clock += DAY - 1;
  await server().tick();
  assert.equal(created, 1);
  clock += 1;
  await Promise.all([server().tick(), server().tick()]);
  assert.equal(created, 2);
  assert.equal((await files()).length, 2);
});

async function recoverAfterRollback(delay: number) {
  await server({ keep: 1 }).tick();
  const [old] = await files();
  clock += DAY;
  const unit = createUnitOfWork(db);
  let rolledBack = false;
  const interrupted = new BackupScheduler({
    run: (work) => unit.run(async (repositories) => {
      const result = await work(repositories);
      if (!rolledBack && (await files()).length === 2) {
        rolledBack = true;
        throw new Error("commit failed after rename");
      }
      return result;
    }),
  }, { directory: folder, keep: 1, includeSecrets: false }, { createArchive, verifyArchive: verifyBackup, now });
  await interrupted.tick();
  assert.ok(rolledBack);
  const published = (await files()).find((name) => name !== old)!;
  assert.ok(published.endsWith(".tar.gz"));
  const tracked = () => unit.run(({ backupSchedule }) => backupSchedule.listFiles(folder));
  assert.deepEqual(await tracked(), [old]);
  const publishedAt = clock;
  clock += delay;
  await server({ keep: 1 }).tick();
  const recovered = await schedule();
  assert.equal(recovered.lastSuccessAt, new Date(publishedAt).toISOString());
  assert.equal(recovered.nextRunAt, new Date(publishedAt + DAY).toISOString());
  assert.equal(created, 2);
  assert.deepEqual(await files(), [published]);
  assert.deepEqual(await tracked(), [published]);
  assert.equal((await schedule()).lastFileName, published);
  await verifyBackup(path.join(folder, published));
  return { published, tracked };
}

test("short restart reconciles a published archive after rollback without duplicating it", async () => {
  const { published, tracked } = await recoverAfterRollback(BACKUP_RETRY_MS);
  await server({ keep: 1 }).tick();
  assert.equal(created, 2);
  assert.deepEqual(await files(), [published]);
  assert.deepEqual(await tracked(), [published]);
});

test("three-day restart reconciles the old archive then replaces it with an overdue backup", async () => {
  const { published, tracked } = await recoverAfterRollback(3 * DAY);
  await server({ keep: 1 }).tick();
  assert.equal(created, 3);
  const [fresh] = await files();
  assert.ok(fresh && fresh !== published);
  assert.deepEqual(await files(), [fresh]);
  assert.deepEqual(await tracked(), [fresh]);
  assert.equal((await schedule()).lastSuccessAt, now().toISOString());
  assert.equal((await verifyBackup(path.join(folder, fresh))).createdAt, now().toISOString());
});

test("a server that stops mid-backup is replaced after its claim expires, and cannot finish late", async () => {
  let release = () => {};
  let started = () => {};
  const running = new Promise<void>((resolve) => { started = resolve; });
  const stuck = server({}, async (outputPath) => { await fs.writeFile(outputPath, "late"); started(); await new Promise<void>((resolve) => { release = resolve; }); });
  const late = stuck.tick();
  await running;
  const service = new BackupScheduleApplicationService(createUnitOfWork(db), { directory: folder, keep: 2, includeSecrets: false }, now);
  assert.equal((await service.status({ actor: { userId: people.admin, kind: "HUMAN", role: "ADMIN", tokenScopes: null } })).running, true);
  await server().tick();
  assert.equal(created, 0, "another server waits");
  assert.equal((await files()).filter((name) => name.endsWith(".partial")).length, 1);
  clock += BACKUP_LEASE_MS;
  await server().tick();
  assert.equal(created, 1);
  release();
  await late;
  assert.equal((await files()).length, 1, "no second backup and no incomplete file");
  assert.deepEqual(await notified(), []);
});

test("only recorded files are deleted, and only after a new backup succeeds", async () => {
  const own = ["notes.txt", "workspace.tar.gz", "taskforge-scheduled-20200101T000000Z-0123abcd.tar.gz"];
  await fs.mkdir(folder);
  for (const name of own) await fs.writeFile(path.join(folder, name), "mine");
  const outside = path.join(testDir, "outside.txt");
  await fs.writeFile(outside, "mine");
  await db.prepare("INSERT INTO scheduled_backup_files (file_name, folder, created_at) VALUES ('../outside.txt', ?, '2020-01-01T00:00:00.000Z')").run(folder);
  for (let day = 0; day < 2; day += 1) { await server().tick(); clock += DAY; }
  const kept = await files();
  assert.equal(kept.length, own.length + 2);

  failure = new Error("nope");
  await server({ keep: 1 }).tick();
  assert.deepEqual(await files(), kept, "a failed backup deletes nothing and leaves no partial file");

  failure = null;
  clock += BACKUP_RETRY_MS;
  await server().tick();
  const latest = await files();
  assert.equal(latest.length, own.length + 2);
  for (const name of own) assert.ok(latest.includes(name), name);
  assert.equal(latest.filter((name) => !own.includes(name) && kept.includes(name)).length, 1, "only the oldest scheduled copy is gone");
  assert.equal(await fs.readFile(outside, "utf8"), "mine");
});

test("a failure is shown and alerts active administrators once until a backup succeeds", async () => {
  await db.prepare("INSERT INTO alert_channels (channel, credential_ciphertext, account_id, account_name, public_url, updated_at) VALUES ('TELEGRAM', 'x', '1', 'bot', 'http://tasks.example', '2026-01-01')").run();
  for (const [id, destination] of [[people.admin, "admin-chat"], [people.member, "member-chat"]]) await db.prepare("INSERT INTO alert_subscriptions (user_id, channel, enabled, destination, updated_at) VALUES (?, 'TELEGRAM', 1, ?, '2026-01-01')").run(id, destination);
  await server().tick();
  const lastSuccessAt = (await schedule()).lastSuccessAt;

  clock += DAY;
  failure = Object.assign(new Error("tar failed: password=hunter2 /private/path: No space left on device"));
  for (let attempt = 0; attempt < 3; attempt += 1) { await server().tick(); await server().tick(); await alerts.tick(); clock += BACKUP_RETRY_MS; }
  assert.equal(created, 4, "tries again, but not at every check");
  const failed = await schedule();
  assert.deepEqual([failed.failing, failed.lastError, failed.lastSuccessAt], [true, "There is not enough disk space for the backup", lastSuccessAt]);
  assert.deepEqual((await notified()).sort(), [people.admin, people.second].sort());
  assert.deepEqual(sent, [{ destination: "admin-chat", text: "The scheduled database backup failed\n\nOpen Settings to see why.\nhttp://tasks.example/?settings=backup" }]);
  assert.doesNotMatch(JSON.stringify([failed, sent, logs]), /hunter2/);
  const { AlertConversation } = await import("../src/application/alert-conversation.js");
  const unit = createUnitOfWork(db);
  const account = await unit.run(({ alerts }) => alerts.findChannel("TELEGRAM"));
  const conversation = new AlertConversation(unit, async () => null);
  const reply = await conversation.respond(account!, { type: "REPLY", alertId: "1", messageId: "2", destination: "admin-chat", label: "Admin", text: "Status?" });
  assert.match(reply.text, /Open Settings/);
  const deliveries = await app.inject({ url: "/api/alerts/deliveries", headers: { authorization: `Bearer ${createJwt({ id: people.admin, kind: "HUMAN", role: "ADMIN" })}` } });
  assert.deepEqual(deliveries.json().deliveries.map((entry: Record<string, unknown>) => [entry.itemType, entry.projectKey, entry.taskNumber, entry.status]), [["BACKUP_FAILED", null, null, "DELIVERED"]]);

  failure = null;
  await server().tick();
  await alerts.tick();
  const recovered = await schedule();
  assert.deepEqual([recovered.failing, recovered.lastError], [false, "There is not enough disk space for the backup"]);

  clock += DAY;
  failure = new Error("again");
  await server().tick();
  await alerts.tick();
  assert.equal(sent.length, 2, "a new failure after a good backup is new");
  assert.equal((await notified()).length, 4);
});

test("a folder that cannot be used is reported", async () => {
  await fs.writeFile(path.join(testDir, "blocked"), "a file");
  await server({ directory: path.join(testDir, "blocked", "backups") }).tick();
  assert.equal((await schedule()).lastError, "The backup folder does not exist or is not a folder");
});

test("without a folder nothing runs, and only administrators can read the schedule", async () => {
  await server({ directory: null }).tick();
  assert.equal(created, 0);
  assert.equal((await status(people.member, "MEMBER")).statusCode, 403);
  const current = await schedule();
  assert.deepEqual([current.enabled, current.folder, current.keep, current.includeSecrets, current.lastSuccessAt, current.failing], [true, folder, 2, false, null, false]);
});
