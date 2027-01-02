import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import mysql from "mysql2/promise";
import { useIsolatedDatabase } from "./support/isolated-database.js";

const testDir = mkdtempSync(path.join(tmpdir(), "taskforge-agent-run-kinds-"));
const dropDatabase = await useIsolatedDatabase(testDir);
process.env.ATTACHMENTS_PATH = path.join(testDir, "attachments");
process.env.JWT_SECRET = "test-secret-at-least-long-enough";
process.env.TEST = "1";

const { createMysqlAdapter, createSqliteAdapter, db, migrations, runMigrations } = await import("../src/db/database.js");
const { buildApp } = await import("../src/app.js");
const { createJwt } = await import("../src/lib/auth.js");
type Migration = import("../src/db/database.js").Migration;

const VERSION = "0039_agent_run_kinds";
const now = "2026-08-24T15:30:00.000Z";
const isMysql = db.dialect === "mysql";

after(async () => {
  await db.close();
  await dropDatabase();
  rmSync(testDir, { recursive: true, force: true });
});

/** The registry of a release before 0039, with 0010 as it was before commit b7cd08b edited it. */
function originalMigrations(): Migration[] {
  const index = migrations.findIndex((migration) => migration.version === VERSION);
  assert.ok(index > 0);
  return migrations.slice(0, index).map((migration) => migration.version !== "0010_agent_runs" ? migration : {
    ...migration,
    up: (executor, dialect) => migration.up({
      ...executor,
      run: (sql, params) => {
        if (sql.startsWith("CREATE TABLE")) assert.match(sql, /'REVIEW', 'RE_REVIEW', 'FIX'/);
        return executor.run(sql.replace("'REVIEW', 'RE_REVIEW', 'FIX'", "'REVIEW'"), params);
      },
    }, dialect),
  });
}

/** Empty the database this file owns and return a direct connection to it. */
async function recreateDatabase() {
  await db.close();
  if (!isMysql) {
    const file = process.env.DATABASE_PATH!;
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
    return createSqliteAdapter(file);
  }
  const url = new URL(process.env.DATABASE_URL!);
  const name = url.pathname.slice(1);
  assert.match(name, /^taskforge_isolated_/);
  const connection = await mysql.createConnection(process.env.TEST_DATABASE_URL!);
  try {
    await connection.query(`DROP DATABASE \`${name}\``);
    await connection.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await connection.end();
  }
  return createMysqlAdapter(url.toString());
}

/** Everything the migration could change, exactly as the database stores it. */
async function schema() {
  if (!isMysql) return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
  const tables = await db.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name").all<{ name: string }>();
  return Promise.all(tables.map(({ name }) => db.prepare(`SHOW CREATE TABLE \`${name}\``).get()));
}

/** The schema without the differences a rebuild leaves: SQLite quotes the renamed table, MySQL renames and reorders the CHECK. */
async function comparableSchema() {
  return (await schema()).flatMap((entry) => Object.values(entry ?? {}).flatMap((value) => String(value).split("\n")))
    .map((line) => line.replace("CREATE TABLE \"agent_runs\"", "CREATE TABLE agent_runs").replace(/CONSTRAINT `(agent_runs_chk_\d+|chk_agent_runs_kind)`/, "CONSTRAINT").replace(/,$/, ""))
    .sort();
}

async function runMigrationAgain() {
  // Later migrations run again too, because the ledger may not have gaps.
  await db.prepare("DELETE FROM schema_migrations WHERE version >= ?").run(VERSION);
  await db.close();
  await db.reopen();
  assert.ok(await db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(VERSION));
}

const ids = { owner: randomUUID(), agent: randomUUID(), project: randomUUID(), task: randomUUID(), implementation: randomUUID(), review: randomUUID(), finding: randomUUID() };
const sha = "a".repeat(40);
const timestamps = { created_at: now, updated_at: now };
const scope = { run_id: ids.review, task_id: ids.task };
const owned = { ...scope, project_id: ids.project };

/** Every table that references agent_runs, with one row for a run that the migration must keep. */
const dependents: Record<string, Record<string, unknown>> = {
  agent_run_handoffs: { ...scope, branch: "agent/old", head_sha: sha, status: "PUBLISHED", ...timestamps },
  agent_logs: { id: randomUUID(), ...scope, provider: "custom", stream: "stdout", category: "output", sequence: 1, content: "Reviewed", created_at: now },
  agent_run_credentials: { ...owned, user_id: ids.agent, run_attempt: 1, token_prefix: "tf_run", token_hash: "b".repeat(64), token_ciphertext: "cipher", permissions: "[]", expires_at: now, ...timestamps },
  agent_run_interventions: { request_id: "request-1", run_id: ids.review, actor_id: ids.owner, action: "PAUSE", payload_hash: "c".repeat(64), result_version: 1, created_at: now },
  agent_plans: { id: randomUUID(), task_id: ids.task, source_run_id: ids.implementation, version: 1, status: "APPROVED", summary: "Plan", risks: "[]", acceptance_evidence: "[]", items: "[]", created_task_ids: "[]", idempotency_key: "plan-1", proposed_by_id: ids.agent, created_at: now },
  agent_context_packs: { id: randomUUID(), ...owned, version: 1, fingerprint: "d".repeat(64), content: "{}", refresh_reason: "INITIAL", created_by_id: ids.owner, created_at: now },
  agent_usage_events: { id: randomUUID(), ...owned, event_id: "usage-1", provider: "custom", model: "model", input_tokens: 7, created_at: now },
  agent_artifacts: { id: randomUUID(), ...owned, head_sha: sha, artifact_type: "TEST_RESULT", name: "Tests", media_type: "text/plain", file_size: 4, content_hash: "e".repeat(64), metadata_json: "{}", content: Buffer.from("pass"), created_by_id: ids.agent, created_at: now },
  task_findings: { id: ids.finding, ...scope, author_id: ids.owner, severity: "P1", title: "Broken", body: "Fix this", disposition: "OPEN", ...timestamps },
  task_gate_evidence: { task_id: ids.task, head_sha: sha, required_checks: "[]", checks_json: "[]", required_artifact_types: "[]", implementation_run_id: ids.implementation, implementation_agent_id: ids.agent, updated_at: now },
};

test("a new database passes through the agent run kind migration unchanged", async () => {
  const before = await schema();
  await runMigrationAgain();
  assert.deepEqual(await schema(), before);
});

test("a database created with the original 0010 schema accepts FIX and RE_REVIEW runs after upgrading", async () => {
  const fresh = await comparableSchema();
  const old = await recreateDatabase();
  const insert = (table: string, row: Record<string, unknown>) => old.run(`INSERT INTO ${table} (${Object.keys(row).map((column) => `\`${column}\``).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
  const read = async (all: (sql: string) => Promise<unknown[]>) => {
    const rows: Record<string, unknown[]> = {};
    for (const table of ["agent_runs", ...Object.keys(dependents)]) rows[table] = (await all(`SELECT * FROM ${table}`)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return rows;
  };
  const run = { task_id: ids.task, project_id: ids.project, requested_by_id: ids.owner, ...timestamps };
  let before: Record<string, unknown[]>;
  try {
    await runMigrations(old, db.dialect, originalMigrations());
    await insert("users", { id: ids.owner, email: "owner@example.test", name: "Owner", kind: "HUMAN", role: "ADMIN", created_at: now });
    await insert("users", { id: ids.agent, email: "agent@example.test", name: "Agent", kind: "AGENT", role: "MEMBER", created_at: now });
    await insert("projects", { id: ids.project, key: "OLD", name: "Old project", description: "", available_statuses: JSON.stringify(["TODO", "IN_PROGRESS", "IN_REVIEW", "FIX_NEEDED", "DONE"]), owner_id: ids.owner, ...timestamps });
    await insert("tasks", { id: ids.task, project_id: ids.project, number: 1, title: "Old task", description: "", definition_of_done: "", status: "IN_REVIEW", creator_id: ids.owner, assignee_id: ids.agent, ...timestamps });
    await insert("agent_runs", { ...run, id: ids.implementation, kind: "IMPLEMENTATION", status: "SUCCEEDED", attempt_count: 2, executed_by_id: ids.agent, model: "model", completed_at: now });
    await insert("agent_runs", { ...run, id: ids.review, kind: "REVIEW", status: "FAILED", last_error: "Stopped", control_state: "PAUSED", control_version: 3 });
    for (const [table, row] of Object.entries(dependents)) await insert(table, row);
    for (const kind of ["FIX", "RE_REVIEW"]) await assert.rejects(insert("agent_runs", { ...run, id: randomUUID(), kind, status: "PENDING" }), /CHECK constraint failed|Check constraint .* is violated/i);
    before = await read((sql) => old.all(sql, []));
    assert.deepEqual(Object.values(before).map((rows) => rows.length), [2, ...Object.keys(dependents).map(() => 1)]);
  } finally {
    await old.close();
  }

  await db.reopen();
  // Migration 0046 adds a nullable delivery column; legacy gate values are unchanged.
  before.task_gate_evidence = before.task_gate_evidence!.map((row) => ({ ...(row as object), delivery_json: null, repair_json: null, head_recorded_at: now }));
  before.agent_plans = before.agent_plans!.map((row) => ({ ...(row as object), criteria_json: null, expected_files: null }));
  before.agent_runs = before.agent_runs!.map((row) => ({ ...(row as object), prior_contributors: null, provider: null, moved_from_provider: null, retry_at: null, retry_reason: null, retry_count: 0, moved_from_agent_id: null, repair_kind: null, repair_reason: null }));
  assert.deepEqual(await read((sql) => db.prepare(sql).all()), before);
  assert.deepEqual(await comparableSchema(), fresh, "the upgraded schema matches a new database");

  // The same state as a database whose table was already repaired by hand.
  const repaired = await schema();
  await runMigrationAgain();
  assert.deepEqual(await schema(), repaired);

  const app = await buildApp();
  try {
    const headers = { authorization: `Bearer ${createJwt({ id: ids.owner, kind: "HUMAN", role: "ADMIN" })}` };
    const response = await app.inject({ method: "POST", url: `/api/findings/${ids.finding}/disposition`, headers, payload: { disposition: "FIX_NEEDED", reason: "Must be fixed" } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((await db.prepare("SELECT status FROM tasks WHERE id = ?").get(ids.task))?.status, "FIX_NEEDED");
    assert.deepEqual((await db.prepare("SELECT status FROM agent_runs WHERE kind = 'FIX' AND task_id = ?").all(ids.task)).map((row) => row.status), ["PENDING"]);
    const reReview = await app.inject({ method: "POST", url: `/api/tasks/${ids.task}/runs`, headers, payload: { kind: "RE_REVIEW" } });
    assert.equal(reReview.statusCode, 201, reReview.body);
  } finally {
    await app.close();
  }

  await assert.rejects(db.prepare("UPDATE agent_runs SET kind = 'OTHER' WHERE id = ?").run(ids.review), "unknown kinds are still refused");
  await assert.rejects(db.prepare("UPDATE agent_logs SET run_id = 'missing'").run(), "foreign keys to agent_runs are still enforced");
  await db.prepare("DELETE FROM agent_runs WHERE id = ?").run(ids.review);
  assert.equal(await db.prepare("SELECT 1 FROM agent_run_handoffs WHERE run_id = ?").get(ids.review), undefined);
  assert.equal((await db.prepare("SELECT run_id FROM task_findings WHERE id = ?").get(ids.finding))?.run_id, null);
});
