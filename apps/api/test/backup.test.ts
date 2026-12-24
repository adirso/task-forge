import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { after, test } from "node:test";
import Sqlite from "better-sqlite3";
import mysql from "mysql2/promise";

const execFile = promisify(execFileCallback);
const root = mkdtempSync(path.join(tmpdir(), "taskforge-backup-test-"));
const sourceDatabase = path.join(root, "source.db");
const sourceAttachments = path.join(root, "source-attachments");
process.env.DATABASE_DRIVER = "sqlite";
process.env.DATABASE_PATH = sourceDatabase;
process.env.ATTACHMENTS_PATH = sourceAttachments;
process.env.JWT_SECRET = "test-secret-at-least-long-enough";
process.env.TEST = "1";

const database = await import("../src/db/database.js");
const backup = await import("../src/backup.js");
const { db } = database;

const ids = {
  user: "10000000-0000-4000-8000-000000000001",
  project: "20000000-0000-4000-8000-000000000001",
  task: "30000000-0000-4000-8000-000000000001",
  update: "40000000-0000-4000-8000-000000000001",
  attachment: "50000000-0000-4000-8000-000000000001",
  token: "60000000-0000-4000-8000-000000000001",
  run: "70000000-0000-4000-8000-000000000001",
  artifact: "80000000-0000-4000-8000-000000000001",
};

async function seed() {
  const now = "2026-08-23T00:00:00.000Z";
  await db.prepare("INSERT INTO users (id, email, name, password_hash, kind, role, webhook_url, webhook_secret_ciphertext, webhook_secret_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(ids.user, "restore@example.test", "Restore User", "password-hash", "HUMAN", "ADMIN", "https://agent.example.test/hook", "encrypted-secret", 3, now);
  await db.prepare("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(ids.project, "RST", "Restore Project", "Representative backup project", ids.user, now, now);
  await db.prepare("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, priority, type, creator_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(ids.task, ids.project, 1, "Round-trip task", "A task that must survive restore", "Rows and files are preserved", "IN_PROGRESS", "HIGH", "FEATURE", ids.user, 0, now, now);
  await db.prepare("INSERT INTO task_updates (id, task_id, author_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(ids.update, ids.task, ids.user, "A note that must survive restore", now, now);
  await db.prepare("INSERT INTO api_tokens (id, user_id, name, token_prefix, token_hash, token_ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(ids.token, ids.user, "restore-token", "tf_test", "hash-that-is-not-a-secret", "encrypted-token", now);
  await db.prepare("INSERT INTO alert_channels (channel, credential_ciphertext, account_id, account_name, public_url, updated_at) VALUES ('TELEGRAM', 'encrypted-bot-token', '1', 'bot', 'http://localhost', ?)").run(now);
  await db.prepare("INSERT INTO alert_subscriptions (user_id, channel, enabled, destination, updated_at) VALUES (?, 'TELEGRAM', 1, '501', ?)").run(ids.user, now);
  await db.prepare("INSERT INTO account_links (id, kind, token_hash, email, user_id, created_by_id, expires_at, created_at) VALUES ('link-1', 'RESET', 'link-hash', 'a@example.com', ?, ?, ?, ?)").run(ids.user, ids.user, now, now);
  await fs.mkdir(sourceAttachments, { recursive: true });
  await fs.writeFile(path.join(sourceAttachments, ids.attachment), "attachment survives restore");
  await db.prepare("INSERT INTO task_attachments (id, task_id, file_name, mime_type, file_size, storage_key, uploaded_by_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(ids.attachment, ids.task, "evidence.txt", "text/plain", 28, ids.attachment, ids.user, now);
}

async function rewriteArchive(source: string, destination: string, mutate: (staging: string) => Promise<void>) {
  const staging = await fs.mkdtemp(path.join(root, "archive-edit-"));
  try {
    await execFile("tar", ["-xzf", source, "-C", staging]);
    await mutate(staging);
    await execFile("tar", ["-czf", destination, "-C", staging, "manifest.json", "database.sqlite", "attachments"]);
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
}

await seed();

after(async () => {
  await db.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("SQLite backup round-trips data, attachments, redaction, and secure mode", async () => {
  const archivePath = path.join(root, "workspace.tar.gz");
  const manifest = await backup.createBackup({ outputPath: archivePath, databasePath: sourceDatabase, attachmentsPath: sourceAttachments, databaseDriver: "sqlite" });
  assert.equal(manifest.formatVersion, 1);
  assert.deepEqual(manifest.redacted, ["users.password_hash", "users.webhook_url", "users.webhook_secret_ciphertext", "users.webhook_secret_version", "api_tokens", "alert_channels", "alert_subscriptions", "account_links"]);
  assert.ok(manifest.files["database.sqlite"]);
  assert.ok(manifest.files[`attachments/${ids.attachment}`]);

  const restoredDatabase = path.join(root, "restored.db");
  const restoredAttachments = path.join(root, "restored-attachments");
  await backup.restoreBackup({ inputPath: archivePath, databasePath: restoredDatabase, attachmentsPath: restoredAttachments, databaseDriver: "sqlite" });
  const restored = new Sqlite(restoredDatabase, { readonly: true });
  assert.equal(restored.prepare("SELECT name FROM projects WHERE id = ?").get(ids.project)?.name, "Restore Project");
  assert.equal(restored.prepare("SELECT body FROM task_updates WHERE id = ?").get(ids.update)?.body, "A note that must survive restore");
  for (const table of ["api_tokens", "alert_channels", "alert_subscriptions", "account_links"]) assert.equal(restored.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, 0, table);
  assert.equal(restored.prepare("SELECT password_hash, webhook_url, webhook_secret_ciphertext FROM users WHERE id = ?").get(ids.user)?.password_hash, null);
  restored.close();
  assert.equal(await fs.readFile(path.join(restoredAttachments, ids.attachment), "utf8"), "attachment survives restore");

  const secureArchive = path.join(root, "workspace-secure.tar.gz");
  await backup.createBackup({ outputPath: secureArchive, databasePath: sourceDatabase, attachmentsPath: sourceAttachments, databaseDriver: "sqlite", includeSecrets: true });
  const secureDatabase = path.join(root, "secure.db");
  const secureAttachments = path.join(root, "secure-attachments");
  await backup.restoreBackup({ inputPath: secureArchive, databasePath: secureDatabase, attachmentsPath: secureAttachments, databaseDriver: "sqlite" });
  const secure = new Sqlite(secureDatabase, { readonly: true });
  assert.equal(secure.prepare("SELECT password_hash FROM users WHERE id = ?").get(ids.user)?.password_hash, "password-hash");
  assert.equal(secure.prepare("SELECT COUNT(*) AS count FROM api_tokens").get()?.count, 1);
  secure.close();
});

test("corrupt and incomplete archives fail before overwriting an existing restore", async () => {
  const sourceArchive = path.join(root, "workspace-for-failure.tar.gz");
  await backup.createBackup({ outputPath: sourceArchive, databasePath: sourceDatabase, attachmentsPath: sourceAttachments, databaseDriver: "sqlite" });
  const targetDatabase = path.join(root, "failure-target.db");
  const targetAttachments = path.join(root, "failure-attachments");
  await backup.restoreBackup({ inputPath: sourceArchive, databasePath: targetDatabase, attachmentsPath: targetAttachments, databaseDriver: "sqlite" });
  const originalDatabase = await fs.readFile(targetDatabase);
  const originalAttachment = await fs.readFile(path.join(targetAttachments, ids.attachment));

  await backup.restoreBackup({ inputPath: sourceArchive, databasePath: targetDatabase, attachmentsPath: targetAttachments, databaseDriver: "sqlite", force: true });
  const retainedDatabaseCopies = (await fs.readdir(root)).filter((entry) => entry.startsWith("failure-target.db.previous-"));
  const retainedAttachmentCopies = (await fs.readdir(root)).filter((entry) => entry.startsWith("failure-attachments.previous-"));
  assert.equal(retainedDatabaseCopies.length, 1);
  assert.equal(retainedAttachmentCopies.length, 1);
  assert.deepEqual(await fs.readFile(path.join(root, retainedDatabaseCopies[0])), originalDatabase);
  assert.deepEqual(await fs.readFile(path.join(root, retainedAttachmentCopies[0], ids.attachment)), originalAttachment);

  const missingArchive = path.join(root, "missing-file.tar.gz");
  await rewriteArchive(sourceArchive, missingArchive, async (staging) => { await fs.rm(path.join(staging, "attachments", ids.attachment)); });
  await assert.rejects(backup.restoreBackup({ inputPath: missingArchive, databasePath: targetDatabase, attachmentsPath: targetAttachments, databaseDriver: "sqlite", force: true }), /missing|checksum|attachment/i);
  assert.deepEqual(await fs.readFile(targetDatabase), originalDatabase);
  assert.deepEqual(await fs.readFile(path.join(targetAttachments, ids.attachment)), originalAttachment);

  const corruptArchive = path.join(root, "corrupt-file.tar.gz");
  await rewriteArchive(sourceArchive, corruptArchive, async (staging) => {
    const manifest = JSON.parse(await fs.readFile(path.join(staging, "manifest.json"), "utf8"));
    manifest.files["database.sqlite"].sha256 = "0".repeat(64);
    await fs.writeFile(path.join(staging, "manifest.json"), JSON.stringify(manifest));
  });
  await assert.rejects(backup.restoreBackup({ inputPath: corruptArchive, databasePath: targetDatabase, attachmentsPath: targetAttachments, databaseDriver: "sqlite", force: true }), /checksum/i);
  assert.deepEqual(await fs.readFile(targetDatabase), originalDatabase);
  assert.deepEqual(await fs.readFile(path.join(targetAttachments, ids.attachment)), originalAttachment);
  await assert.rejects(backup.restoreBackup({ inputPath: sourceArchive, databasePath: targetDatabase, attachmentsPath: targetAttachments, databaseDriver: "sqlite" }), /not empty|force/i);
});

test("backup preserves a database row whose attachment file is missing", async () => {
  await fs.rm(path.join(sourceAttachments, ids.attachment));
  const archivePath = path.join(root, "missing-source.tar.gz");
  const manifest = await backup.createBackup({ outputPath: archivePath, databasePath: sourceDatabase, attachmentsPath: sourceAttachments, databaseDriver: "sqlite" });
  assert.deepEqual(manifest.attachmentKeys, [ids.attachment]);
  assert.equal(manifest.files[`attachments/${ids.attachment}`], undefined);

  const restoredDatabase = path.join(root, "missing-restored.db");
  const restoredAttachments = path.join(root, "missing-restored-attachments");
  await backup.restoreBackup({ inputPath: archivePath, databasePath: restoredDatabase, attachmentsPath: restoredAttachments, databaseDriver: "sqlite" });
  const restored = new Sqlite(restoredDatabase, { readonly: true });
  assert.equal(restored.prepare("SELECT COUNT(*) AS count FROM task_attachments WHERE storage_key = ?").get(ids.attachment)?.count, 1);
  restored.close();
  await assert.rejects(fs.access(path.join(restoredAttachments, ids.attachment)));
});

test("MySQL backup round-trips representative rows and attachments", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const baseUrl = new URL(process.env.TEST_DATABASE_URL!);
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = "/";
  const admin = await mysql.createConnection(adminUrl.toString());
  const sourceName = `taskforge_backup_source_${crypto.randomUUID().replaceAll("-", "")}`;
  const targetName = `taskforge_backup_target_${crypto.randomUUID().replaceAll("-", "")}`;
  const sourceUrl = new URL(baseUrl);
  sourceUrl.pathname = `/${sourceName}`;
  const targetUrl = new URL(baseUrl);
  targetUrl.pathname = `/${targetName}`;
  const sourceAttachments = path.join(root, "mysql-source-attachments");
  const targetAttachments = path.join(root, "mysql-target-attachments");
  await admin.query(`CREATE DATABASE \`${sourceName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.query(`CREATE DATABASE \`${targetName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  try {
    const sourceAdapter = database.createMysqlAdapter(sourceUrl.toString());
    await database.runMigrations(sourceAdapter, "mysql");
    await sourceAdapter.close();
    const connection = await mysql.createConnection(sourceUrl.toString());
    const now = "2026-08-23T00:00:00.000Z";
    await connection.execute("INSERT INTO users (id, email, name, password_hash, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [ids.user, "mysql-restore@example.test", "MySQL Restore User", "password-hash", "HUMAN", "ADMIN", now]);
    await connection.execute("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [ids.project, "MSR", "MySQL Restore Project", "", ids.user, now, now]);
    await connection.execute("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, priority, type, creator_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [ids.task, ids.project, 1, "MySQL task", "", "", "TODO", "MEDIUM", "FEATURE", ids.user, 0, now, now]);
    await connection.execute("INSERT INTO task_updates (id, task_id, author_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [ids.update, ids.task, ids.user, "MySQL note", now, now]);
    await connection.execute("INSERT INTO task_status_history (id, task_id, status, entered_at, exited_at, duration_seconds) VALUES (?, ?, ?, ?, ?, ?)", ["90000000-0000-4000-8000-000000000001", ids.task, "TODO", now, null, null]);
    await connection.execute("INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [ids.run, ids.task, ids.project, ids.user, "IMPLEMENTATION", "SUCCEEDED", now, now]);
    const artifactContent = Buffer.from([0, 255, 1, 128, 42]);
    await connection.execute("INSERT INTO agent_artifacts (id, run_id, task_id, project_id, head_sha, artifact_type, name, media_type, file_size, content_hash, metadata_json, content, created_by_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [ids.artifact, ids.run, ids.task, ids.project, "a".repeat(40), "COMMIT", "binary fixture", "application/octet-stream", artifactContent.length, "b".repeat(64), JSON.stringify({ source: "backup-test" }), artifactContent, ids.user, now]);
    await connection.execute("INSERT INTO task_attachments (id, task_id, file_name, mime_type, file_size, storage_key, uploaded_by_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [ids.attachment, ids.task, "mysql.txt", "text/plain", 12, ids.attachment, ids.user, now]);
    await connection.end();
    await fs.mkdir(sourceAttachments, { recursive: true });
    await fs.writeFile(path.join(sourceAttachments, ids.attachment), "mysql content");
    const archivePath = path.join(root, "mysql-workspace.tar.gz");
    await backup.createBackup({ outputPath: archivePath, databaseDriver: "mysql", databaseUrl: sourceUrl.toString(), attachmentsPath: sourceAttachments });
    await backup.restoreBackup({ inputPath: archivePath, databaseDriver: "mysql", databaseUrl: targetUrl.toString(), attachmentsPath: targetAttachments });
    const restored = await mysql.createConnection(targetUrl.toString());
    const [rows] = await restored.execute("SELECT name FROM projects WHERE id = ?", [ids.project]);
    assert.equal((rows as Array<{ name: string }>)[0]?.name, "MySQL Restore Project");
    const [notes] = await restored.execute("SELECT body FROM task_updates WHERE id = ?", [ids.update]);
    assert.equal((notes as Array<{ body: string }>)[0]?.body, "MySQL note");
    const [history] = await restored.execute("SELECT status FROM task_status_history WHERE task_id = ?", [ids.task]);
    assert.equal((history as Array<{ status: string }>)[0]?.status, "TODO");
    const [artifacts] = await restored.execute("SELECT content FROM agent_artifacts WHERE id = ?", [ids.artifact]);
    assert.deepEqual((artifacts as Array<{ content: Buffer }>)[0]?.content, Buffer.from([0, 255, 1, 128, 42]));
    await restored.end();
    assert.equal(await fs.readFile(path.join(targetAttachments, ids.attachment), "utf8"), "mysql content");
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS \`${sourceName}\``);
    await admin.query(`DROP DATABASE IF EXISTS \`${targetName}\``);
    await admin.end();
  }
});

test("the backup command finishes on its own and replaces the database without stale write-ahead data", async () => {
  const directory = await fs.mkdtemp(path.join(root, "cli-"));
  const databasePath = path.join(directory, "taskforge.db");
  const archive = path.join(directory, "backup.tar.gz");
  const databaseEnv = await cliDatabase(databasePath);
  const run = (...args: string[]) => execFile(process.execPath, ["--import", "tsx", path.resolve(import.meta.dirname, "../src/backup.ts"), ...args], {
    env: { ...process.env, ...databaseEnv.env, ATTACHMENTS_PATH: path.join(directory, "attachments") }, timeout: 30_000,
  });
  try {
    await run("create", "--output", archive, "--include-secrets");
    if (databaseEnv.env.DATABASE_DRIVER === "sqlite") {
      // A newer release migrated the database, then the operator went back to this version.
      const newer = new Sqlite(databasePath);
      newer.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES ('9999_from_a_newer_release', '2026-01-01')").run();
      newer.close();
    }
    await run("restore", "--input", archive, "--force");
    assert.deepEqual((await fs.readdir(directory)).filter((name) => /\.db-(wal|shm)$/.test(name)), []);
  } finally { await databaseEnv.drop(); }
});

/** A database for the command to open: SQLite by default, or a new schema on the MySQL test server. */
async function cliDatabase(databasePath: string) {
  const shared = process.env.TEST_DATABASE_URL;
  if (!shared) return { env: { DATABASE_DRIVER: "sqlite", DATABASE_PATH: databasePath }, drop: async () => undefined };
  const name = `taskforge_cli_${crypto.randomUUID().replaceAll("-", "")}`;
  const query = async (sql: string) => {
    const connection = await mysql.createConnection(shared);
    try { await connection.query(sql); } finally { await connection.end(); }
  };
  await query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const url = new URL(shared);
  url.pathname = `/${name}`;
  return { env: { DATABASE_DRIVER: "mysql", DATABASE_URL: url.toString() }, drop: () => query(`DROP DATABASE \`${name}\``) };
}
