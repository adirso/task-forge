import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import mysql from "mysql2/promise";

const testRoot = mkdtempSync(path.join(tmpdir(), "taskforge-versioned-migrations-"));
process.env.DATABASE_DRIVER = "sqlite";
process.env.DATABASE_PATH = path.join(testRoot, "module-bootstrap.db");
process.env.JWT_SECRET = "test-secret-at-least-long-enough";
process.env.TEST = "1";

const databaseModule = await import("../src/db/database.js");
const {
  LEGACY_MIGRATION_VERSIONS,
  createMysqlAdapter,
  createSqliteAdapter,
  db,
  migrations,
  runMigrations,
} = databaseModule;
type Adapter = import("../src/db/database.js").Adapter;
type DatabaseDriver = import("../src/db/database.js").DatabaseDriver;

after(async () => {
  await db.close();
  rmSync(testRoot, { recursive: true, force: true });
});

const mysqlTestUrl = process.env.TEST_DATABASE_URL;

test("SQLite artifacts survive restart and preserve content integrity", async () => {
  const databasePath = path.join(testRoot, `${crypto.randomUUID()}-artifact-restart.db`);
  const first = createSqliteAdapter(databasePath);
  const now = "2026-09-10T12:00:00.000Z";
  const content = Buffer.from('{"status":"PASS"}');
  const contentHash = createHash("sha256").update(content).digest("hex");
  await runMigrations(first, "sqlite");
  await first.run("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, 'AGENT', 'MEMBER', ?)", ["agent-artifact", "artifact@example.test", "Artifact agent", now]);
  await first.run("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)", ["project-artifact", "ART", "Artifact project", "agent-artifact", now, now]);
  await first.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, created_at, updated_at) VALUES (?, ?, 1, ?, '', '', 'IN_PROGRESS', ?, ?, ?)", ["task-artifact", "project-artifact", "Artifact task", "agent-artifact", now, now]);
  await first.run("INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'IMPLEMENTATION', 'SUCCEEDED', ?, ?)", ["run-artifact", "task-artifact", "project-artifact", "agent-artifact", now, now]);
  const insert = "INSERT INTO agent_artifacts (id, run_id, task_id, project_id, head_sha, artifact_type, name, media_type, file_size, content_hash, metadata_json, content, created_by_id, created_at) VALUES (?, ?, ?, ?, ?, 'TEST_RESULT', ?, 'application/json', ?, ?, ?, ?, ?, ?)";
  const values = ["artifact-1", "run-artifact", "task-artifact", "project-artifact", "a".repeat(40), "Tests", content.length, contentHash, JSON.stringify({ command: "npm test", status: "PASS" }), content, "agent-artifact", now];
  await first.run(insert, values);
  await first.close();

  const restarted = createSqliteAdapter(databasePath);
  const artifact = await restarted.get<{ content_hash: string; content: Buffer }>("SELECT content_hash, content FROM agent_artifacts WHERE id = ?", ["artifact-1"]);
  assert.equal(artifact?.content_hash, contentHash);
  assert.equal(createHash("sha256").update(artifact!.content).digest("hex"), contentHash);
  await assert.rejects(restarted.run(insert, ["artifact-2", ...values.slice(1)]), /UNIQUE constraint failed/);
  await restarted.close();
});

test("SQLite archived project state survives restart without touching tasks or phases", async () => {
  const databasePath = path.join(testRoot, `${crypto.randomUUID()}-archive-restart.db`);
  const first = createSqliteAdapter(databasePath);
  const now = "2026-10-29T12:00:00.000Z";
  await runMigrations(first, "sqlite");
  await first.run("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, 'HUMAN', 'ADMIN', ?)", ["owner-archive", "archive@example.test", "Archive owner", now]);
  await first.run("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)", ["project-archive", "ARC", "Archive project", "owner-archive", now, now]);
  await first.run("INSERT INTO phases (id, project_id, number, goal, is_active, created_at, updated_at) VALUES (?, ?, 1, ?, 1, ?, ?)", ["phase-archive", "project-archive", "Goal", now, now]);
  await first.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, phase_id, created_at, updated_at) VALUES (?, ?, 1, ?, '', '', 'IN_PROGRESS', ?, ?, ?, ?)", ["task-archive", "project-archive", "Archived task", "owner-archive", "phase-archive", now, now]);
  await first.run("UPDATE projects SET archived_at = ? WHERE id = ?", [now, "project-archive"]);
  await first.close();

  const restarted = createSqliteAdapter(databasePath);
  await runMigrations(restarted, "sqlite");
  assert.equal((await restarted.get<{ archived_at: string | null }>("SELECT archived_at FROM projects WHERE id = ?", ["project-archive"]))?.archived_at, now);
  assert.equal((await restarted.get<{ status: string }>("SELECT status FROM tasks WHERE id = ?", ["task-archive"]))?.status, "IN_PROGRESS");
  assert.ok(await restarted.get("SELECT 1 FROM phases WHERE id = ?", ["phase-archive"]));
  await restarted.close();
});

async function createFixtureDatabase(driver: DatabaseDriver) {
  if (driver === "sqlite") {
    const databasePath = path.join(testRoot, `${crypto.randomUUID()}.db`);
    return { adapter: createSqliteAdapter(databasePath), createPeer: () => createSqliteAdapter(databasePath), cleanup: async () => {} };
  }

  if (!mysqlTestUrl) throw new Error("TEST_DATABASE_URL is required for MySQL migration fixtures");
  const databaseName = `taskforge_migration_${crypto.randomUUID().replaceAll("-", "")}`;
  const adminUrl = new URL(mysqlTestUrl);
  adminUrl.pathname = "/";
  const admin = await mysql.createConnection(adminUrl.toString());
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const fixtureUrl = new URL(mysqlTestUrl);
  fixtureUrl.pathname = `/${databaseName}`;
  const adapter = createMysqlAdapter(fixtureUrl.toString());
  return {
    adapter,
    createPeer: () => createMysqlAdapter(fixtureUrl.toString()),
    cleanup: async () => {
      await adapter.close();
      await admin.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
      await admin.end();
    },
  };
}

async function withFixture(driver: DatabaseDriver, callback: (adapter: Adapter) => Promise<void>) {
  const fixture = await createFixtureDatabase(driver);
  try {
    await callback(fixture.adapter);
  } finally {
    if (driver === "sqlite") await fixture.adapter.close();
    await fixture.cleanup();
  }
}

const legacyStatuses = ["BACKLOG", "TODO", "IN_PROGRESS", "IN_REVIEW", "DONE"];
const currentStatuses = ["BACKLOG", "REFINING", "TODO", "IN_PROGRESS", "READY_FOR_REVIEW", "IN_REVIEW", "CANCELLED", "DONE"];
const preRemovalStatuses = [...currentStatuses.slice(0, 3), "READY_FOR_DEV", ...currentStatuses.slice(3)];

async function createLegacyFixture(adapter: Adapter, driver: DatabaseDriver, markerEra = false, invalidStatus = false) {
  const statuses = markerEra ? preRemovalStatuses : legacyStatuses;
  const check = invalidStatus ? "" : ` CHECK (status IN (${statuses.map((status) => `'${status}'`).join(", ")}))`;
  if (driver === "sqlite") {
    await adapter.run("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT NOT NULL, password_hash TEXT, kind TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'MEMBER', avatar_url TEXT, created_at TEXT NOT NULL)", []);
    await adapter.run("CREATE TABLE projects (id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', repo_url TEXT, color TEXT NOT NULL DEFAULT '#6554C0', owner_id TEXT NOT NULL REFERENCES users(id), next_task_number INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)", []);
    await adapter.run(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, number INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', definition_of_done TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'TODO'${check}, priority TEXT NOT NULL DEFAULT 'MEDIUM', assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL, creator_id TEXT NOT NULL REFERENCES users(id), parent_id TEXT REFERENCES tasks(id) ON DELETE CASCADE, branch TEXT, due_date TEXT, estimate_points INTEGER, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (project_id, number))`, []);
  } else {
    await adapter.run("CREATE TABLE users (id CHAR(36) PRIMARY KEY, email VARCHAR(320) UNIQUE, name VARCHAR(120) NOT NULL, password_hash VARCHAR(255), kind VARCHAR(16) NOT NULL, role VARCHAR(16) NOT NULL DEFAULT 'MEMBER', avatar_url TEXT, created_at VARCHAR(30) NOT NULL) ENGINE=InnoDB", []);
    await adapter.run("CREATE TABLE projects (id CHAR(36) PRIMARY KEY, `key` VARCHAR(8) NOT NULL UNIQUE, name VARCHAR(120) NOT NULL, description TEXT NOT NULL, repo_url TEXT, color CHAR(7) NOT NULL DEFAULT '#6554C0', owner_id CHAR(36) NOT NULL, next_task_number INT NOT NULL DEFAULT 1, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, FOREIGN KEY (owner_id) REFERENCES users(id)) ENGINE=InnoDB", []);
    await adapter.run(`CREATE TABLE tasks (id CHAR(36) PRIMARY KEY, project_id CHAR(36) NOT NULL, number INT NOT NULL, title VARCHAR(240) NOT NULL, description TEXT NOT NULL, definition_of_done TEXT NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'TODO'${check}, priority VARCHAR(16) NOT NULL DEFAULT 'MEDIUM', assignee_id CHAR(36), creator_id CHAR(36) NOT NULL, parent_id CHAR(36), branch VARCHAR(255), due_date VARCHAR(10), estimate_points INT, position INT NOT NULL DEFAULT 0, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, UNIQUE KEY uq_task_number (project_id, number), FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (creator_id) REFERENCES users(id)) ENGINE=InnoDB`, []);
  }

  await adapter.run("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, ?, ?, ?)", ["user-1", "owner@example.test", "Owner", "HUMAN", "ADMIN", "2026-01-01T00:00:00.000Z"]);
  await adapter.run("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", ["project-1", "LEG", "Legacy project", "", "user-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
  await adapter.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ["task-1", "project-1", 1, "Legacy task", "", "", invalidStatus ? "CUSTOM_UNKNOWN" : "TODO", "user-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
  if (invalidStatus) {
    await adapter.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ["task-2", "project-1", 2, "Second invalid task", "", "", "ANOTHER_UNKNOWN", "user-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
  }
  if (markerEra) {
    await adapter.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ["task-ready-for-dev", "project-1", 3, "Legacy ready task", "", "", "READY_FOR_DEV", "user-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
  }

  if (markerEra) {
    await adapter.run("CREATE TABLE schema_migrations (version VARCHAR(120) PRIMARY KEY, applied_at VARCHAR(30) NOT NULL)", []);
    for (const version of LEGACY_MIGRATION_VERSIONS) {
      await adapter.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [version, "2026-08-22T00:00:00.000Z"]);
    }
  }
}

async function assertCurrentSchema(adapter: Adapter, driver: DatabaseDriver, expectsLegacyTask: boolean) {
  const applied = await adapter.all<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version", []);
  for (const migration of migrations) assert.ok(applied.some((row) => row.version === migration.version), `${migration.version} was not recorded`);
  if (expectsLegacyTask) {
    assert.equal((await adapter.get<{ title: string }>("SELECT title FROM tasks WHERE id = ?", ["task-1"]))?.title, "Legacy task");
    const project = await adapter.get<{ available_statuses: string; default_status: string; agent_workflow: string | null; hidden_empty_statuses: string | null }>("SELECT available_statuses, default_status, agent_workflow, hidden_empty_statuses FROM projects WHERE id = ?", ["project-1"]);
    assert.deepEqual(JSON.parse(project!.available_statuses), currentStatuses);
    assert.equal(project!.default_status, "TODO");
    assert.equal(project!.agent_workflow, null, "legacy projects stay opt-in until an administrator enables the workflow");
    assert.deepEqual(JSON.parse(project!.hidden_empty_statuses!), currentStatuses);
    const migratedReady = await adapter.get<{ status: string }>("SELECT status FROM tasks WHERE id = ?", ["task-ready-for-dev"]);
    if (migratedReady) assert.equal(migratedReady.status, "TODO");
    await adapter.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ["task-2", "project-1", 2, "Post-migration task", "", "", "READY_FOR_REVIEW", "user-1", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z"]);
  }
  const hasAgentWorkflowColumn = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'agent_workflow'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'projects' AND column_name = 'agent_workflow'", []));
  assert.equal(hasAgentWorkflowColumn, true);
  const hasHiddenEmptyStatusesColumn = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'hidden_empty_statuses'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'projects' AND column_name = 'hidden_empty_statuses'", []));
  assert.equal(hasHiddenEmptyStatusesColumn, true);
  const hasDependencyResolutionStatusesColumn = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'dependency_resolution_statuses'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'projects' AND column_name = 'dependency_resolution_statuses'", []));
  assert.equal(hasDependencyResolutionStatusesColumn, true);
  const hasReviewPolicyColumn = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'review_policy'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'projects' AND column_name = 'review_policy'", []));
  assert.equal(hasReviewPolicyColumn, true);
  for (const [table, column] of [["projects", "escalation_policy"], ["projects", "management_policy"], ["projects", "management_seen_at"], ["task_management", "dispatched_at"], ["task_holds", "released_at"], ["task_holds", "request"], ["agent_cycle_grants", "additional_runs"], ["agent_runs", "requested_model"], ["agent_runs", "model"], ["agent_runs", "escalation_status"], ["agent_runs", "escalation_reason"]] as const) {
    const present = driver === "sqlite"
      ? await adapter.get(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = '${column}'`, [])
      : await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?", [table, column]);
    assert.ok(present, `${table}.${column}`);
  }
  const hasExecutedByColumn = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('agent_runs') WHERE name = 'executed_by_id'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'agent_runs' AND column_name = 'executed_by_id'", []));
  assert.equal(hasExecutedByColumn, true);
  const hasControlStateColumn = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('agent_runs') WHERE name = 'control_state'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'agent_runs' AND column_name = 'control_state'", []));
  assert.equal(hasControlStateColumn, true);
  const hasInterventionsTable = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_run_interventions'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agent_run_interventions'", []));
  assert.equal(hasInterventionsTable, true);
  const hasGateApprovals = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_gate_approvals'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'task_gate_approvals'", []));
  assert.equal(hasGateApprovals, true);
  const hasCapabilityProfile = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('users') WHERE name = 'capability_profile'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'capability_profile'", []));
  assert.equal(hasCapabilityProfile, true);
  const hasAgentPlans = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_plans'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agent_plans'", []));
  assert.equal(hasAgentPlans, true);
  const hasContextPackVersion = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('agent_runs') WHERE name = 'context_pack_version'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'agent_runs' AND column_name = 'context_pack_version'", []));
  assert.equal(hasContextPackVersion, true);
  const hasContextPacks = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_context_packs'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agent_context_packs'", []));
  assert.equal(hasContextPacks, true);
  const hasUsageEvents = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_usage_events'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agent_usage_events'", []));
  const hasAgentBudgets = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_budgets'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agent_budgets'", []));
  assert.equal(hasUsageEvents, true);
  assert.equal(hasAgentBudgets, true);
  const hasAgentArtifacts = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_artifacts'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agent_artifacts'", []));
  const hasRequiredArtifacts = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('task_gate_evidence') WHERE name = 'required_artifact_types'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'task_gate_evidence' AND column_name = 'required_artifact_types'", []));
  assert.equal(hasAgentArtifacts, true);
  assert.equal(hasRequiredArtifacts, true);
  if (expectsLegacyTask) {
    const project = await adapter.get<{ dependency_resolution_statuses: string; archived_at: string | null }>("SELECT dependency_resolution_statuses, archived_at FROM projects WHERE id = ?", ["project-1"]);
    assert.deepEqual(JSON.parse(project!.dependency_resolution_statuses), ["DONE", "CANCELLED"]);
    assert.equal(project!.archived_at, null, "existing projects remain active after the archive migration");
  }
  const hasArchivedAtColumn = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'archived_at'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'projects' AND column_name = 'archived_at'", []));
  assert.equal(hasArchivedAtColumn, true);
  const hasWebhookTable = driver === "sqlite"
    ? Boolean(await adapter.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'webhook_deliveries'", []))
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'webhook_deliveries'", []));
  assert.equal(hasWebhookTable, true);
  const hasPageIndex = driver === "sqlite"
    ? (await adapter.all<{ name: string }>("PRAGMA index_list(tasks)", [])).some((row) => row.name === "idx_tasks_project_page")
    : Boolean(await adapter.get("SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'tasks' AND index_name = 'idx_tasks_project_page'", []));
  assert.equal(hasPageIndex, true);
}

for (const driver of ["sqlite", "mysql"] as const) {
  if (driver === "mysql") {
    test("concurrent MySQL startup converges on one ordered ledger", { skip: !mysqlTestUrl }, async () => {
      const fixture = await createFixtureDatabase(driver);
      const peer = fixture.createPeer();
      try {
        await Promise.all([runMigrations(fixture.adapter, driver), runMigrations(peer, driver)]);
        assert.equal((await fixture.adapter.all("SELECT version FROM schema_migrations", [])).length, migrations.length);
      } finally {
        await peer.close();
        await fixture.cleanup();
      }
    });
  }

  test(`fresh installs and supported legacy fixtures migrate deterministically on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async (t) => {
    await t.test("fresh install", async () => {
      await withFixture(driver, async (adapter) => {
        await runMigrations(adapter, driver);
        await assertCurrentSchema(adapter, driver, false);
        const handoffTable = driver === "sqlite"
          ? await adapter.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_run_handoffs'", [])
          : await adapter.get("SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agent_run_handoffs'", []);
        assert.ok(handoffTable);
        const credentialTable = driver === "sqlite"
          ? await adapter.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_run_credentials'", [])
          : await adapter.get("SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agent_run_credentials'", []);
        assert.ok(credentialTable);
        await runMigrations(adapter, driver);
        assert.equal((await adapter.all("SELECT version FROM schema_migrations", [])).length, migrations.length);
      });
    });

    for (const [name, markerEra] of [["pre-ledger five-status schema", false], ["pre-registry marker-era schema", true]] as const) {
      await t.test(name, async () => {
        await withFixture(driver, async (adapter) => {
          await createLegacyFixture(adapter, driver, markerEra);
          await runMigrations(adapter, driver);
          await assertCurrentSchema(adapter, driver, true);
          const expectedLedgerSize = migrations.length + (markerEra ? LEGACY_MIGRATION_VERSIONS.length : 0);
          assert.equal((await adapter.all("SELECT version FROM schema_migrations", [])).length, expectedLedgerSize);
        });
      });
    }
  });

  test(`project lessons upgrade from 0056 on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async () => {
    await withFixture(driver, async (adapter) => {
      const index = migrations.findIndex(migration => migration.version === "0056_issue_imports");
      assert.ok(index > 0);
      assert.equal(migrations[index + 1]?.version, "0057_project_lessons");
      await runMigrations(adapter, driver, migrations.slice(0, index + 1));
      await runMigrations(adapter, driver);
      assert.deepEqual(await adapter.all("SELECT cause FROM project_lessons", []), []);
      assert.deepEqual(await adapter.all("SELECT cause FROM lesson_failures", []), []);
    });
  });

  test(`project archive migration retries safely after partial application on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async () => {
    await withFixture(driver, async (adapter) => {
      const archiveIndex = migrations.findIndex((migration) => migration.version === "0033_project_archived_at");
      assert.ok(archiveIndex > 0);
      await runMigrations(adapter, driver, migrations.slice(0, archiveIndex));
      await adapter.run("INSERT INTO users (id, email, name, kind, role, created_at) VALUES (?, ?, ?, 'HUMAN', 'MEMBER', ?)", ["owner-partial", "partial@example.test", "Partial owner", "2026-10-29T00:00:00.000Z"]);
      await adapter.run("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)", ["project-partial", "PRT", "Partial project", "owner-partial", "2026-10-29T00:00:00.000Z", "2026-10-29T00:00:00.000Z"]);
      await adapter.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, created_at, updated_at) VALUES (?, ?, 1, ?, '', '', 'IN_REVIEW', ?, ?, ?)", ["task-partial", "project-partial", "Partial task", "owner-partial", "2026-10-29T00:00:00.000Z", "2026-10-29T00:00:00.000Z"]);
      // Simulate a crash after MySQL committed the ALTER but before the ledger row was written.
      await adapter.run(driver === "mysql" ? "ALTER TABLE projects ADD COLUMN archived_at VARCHAR(30) NULL" : "ALTER TABLE projects ADD COLUMN archived_at TEXT NULL", []);
      await adapter.run("UPDATE projects SET archived_at = ? WHERE id = ?", ["2026-10-29T01:00:00.000Z", "project-partial"]);
      assert.equal(await adapter.get("SELECT 1 FROM schema_migrations WHERE version = ?", ["0033_project_archived_at"]), undefined);

      await runMigrations(adapter, driver);
      assert.ok(await adapter.get("SELECT 1 FROM schema_migrations WHERE version = ?", ["0033_project_archived_at"]));
      assert.equal((await adapter.get<{ archived_at: string | null }>("SELECT archived_at FROM projects WHERE id = ?", ["project-partial"]))?.archived_at, "2026-10-29T01:00:00.000Z");
      assert.equal((await adapter.get<{ status: string }>("SELECT status FROM tasks WHERE id = ?", ["task-partial"]))?.status, "IN_REVIEW");
      assert.equal((await adapter.all("SELECT version FROM schema_migrations", [])).length, migrations.length);
    });
  });

  test(`integration identities can be stored without losing existing users on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async () => {
    await withFixture(driver, async (adapter) => {
      const now = "2026-12-24T00:00:00.000Z";
      const index = migrations.findIndex((migration) => migration.version === "0035_integration_identities");
      assert.ok(index > 0);
      const insertUser = "INSERT INTO users (id, email, name, kind, role, capability_profile, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
      await runMigrations(adapter, driver, migrations.slice(0, index));
      await adapter.run(insertUser, ["owner-kind", "kind@example.test", "Owner", "HUMAN", "ADMIN", null, now]);
      await adapter.run(insertUser, ["agent-kind", "agent-kind@example.test", "Agent", "AGENT", "MEMBER", '{"skills":["api"]}', now]);
      await adapter.run("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)", ["project-kind", "KND", "Kind project", "owner-kind", now, now]);
      await adapter.run("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, 'MEMBER', ?)", ["project-kind", "agent-kind", now]);
      await assert.rejects(adapter.run(insertUser, ["early", "early@example.test", "Early", "INTEGRATION", "MEMBER", null, now]));

      await runMigrations(adapter, driver);
      await adapter.run(insertUser, ["integration-kind", "integration@example.test", "Reports", "INTEGRATION", "MEMBER", null, now]);
      await assert.rejects(adapter.run(insertUser, ["bad", "bad@example.test", "Bad", "ROBOT", "MEMBER", null, now]));
      const agent = await adapter.get<{ capability_profile: unknown }>("SELECT capability_profile FROM users WHERE id = ?", ["agent-kind"]);
      assert.match(JSON.stringify(agent?.capability_profile), /skills/);
      assert.ok(await adapter.get("SELECT 1 FROM project_members WHERE user_id = ?", ["agent-kind"]), "memberships survive the change");
      await assert.rejects(adapter.run("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, 'missing', 'MEMBER', ?)", ["project-kind", now]), "foreign keys to users are still enforced");
      await adapter.run("DELETE FROM users WHERE id = ?", ["agent-kind"]);
      assert.equal(await adapter.get("SELECT 1 FROM project_members WHERE user_id = ?", ["agent-kind"]), undefined);
    });
  });

  test(`earlier usage is only marked as reported when it holds a value on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async () => {
    await withFixture(driver, async (adapter) => {
      const now = "2026-12-24T00:00:00.000Z";
      const index = migrations.findIndex((migration) => migration.version === "0036_agent_usage_reported");
      assert.ok(index > 0);
      await runMigrations(adapter, driver, migrations.slice(0, index));
      await adapter.run("INSERT INTO users (id, email, name, kind, role, created_at) VALUES ('owner-usage', 'usage@example.test', 'Owner', 'HUMAN', 'ADMIN', ?)", [now]);
      await adapter.run("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES ('project-usage', 'USG', 'Usage', '', 'owner-usage', ?, ?)", [now, now]);
      await adapter.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, created_at, updated_at) VALUES ('task-usage', 'project-usage', 1, 'Task', '', '', 'TODO', 'owner-usage', ?, ?)", [now, now]);
      await adapter.run("INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, kind, status, created_at, updated_at) VALUES ('run-usage', 'task-usage', 'project-usage', 'owner-usage', 'IMPLEMENTATION', 'SUCCEEDED', ?, ?)", [now, now]);
      await adapter.run("INSERT INTO agent_plans (id, task_id, source_run_id, version, status, summary, risks, acceptance_evidence, requires_approval, items, created_task_ids, idempotency_key, proposed_by_id, created_at) VALUES ('old-plan','task-usage','run-usage',1,'PROPOSED','Original','[]','[]',1,'[]','{}','old','owner-usage',?)", [now]);
      const insert = "INSERT INTO agent_usage_events (id, run_id, task_id, project_id, event_id, provider, model, input_tokens, output_tokens, cost_micros, tool_calls, runtime_ms, created_at) VALUES (?, 'run-usage', 'task-usage', 'project-usage', ?, 'custom', 'm', ?, 0, ?, 0, 5, ?)";
      await adapter.run(insert, ["silent", "silent", 0, 0, now]);
      await adapter.run(insert, ["spoke", "spoke", 7, 9, now]);
      // Simulate a crash after MySQL committed the first ALTER but before the ledger row was written.
      await adapter.run("ALTER TABLE agent_usage_events ADD COLUMN tokens_reported INTEGER NOT NULL DEFAULT 0", []);

      await runMigrations(adapter, driver);
      assert.ok(await adapter.get("SELECT 1 FROM agent_plans p JOIN agent_runs r ON r.id = p.source_run_id WHERE p.id = 'old-plan' AND r.kind = 'IMPLEMENTATION'", []));
      await adapter.run("INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, kind, status, created_at, updated_at) VALUES ('new-plan','task-usage','project-usage','owner-usage','PLAN','PENDING',?,?)", [now, now]);
      const rows = await adapter.all<Record<string, unknown>>("SELECT id, input_tokens, tokens_reported, cost_reported, tool_calls_reported FROM agent_usage_events ORDER BY id", []);
      assert.deepEqual(rows.map((row) => [row.id, ...[row.input_tokens, row.tokens_reported, row.cost_reported, row.tool_calls_reported].map(Number)]), [["silent", 0, 0, 0, 0], ["spoke", 7, 1, 1, 0]]);
    });
  });

  test(`existing alerts survive and phase alerts can be stored on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async () => {
    await withFixture(driver, async (adapter) => {
      const now = "2026-12-26T00:00:00.000Z";
      const index = migrations.findIndex((migration) => migration.version === "0044_phase_alerts");
      assert.ok(index > 0);
      await runMigrations(adapter, driver, migrations.slice(0, index));
      await adapter.run("INSERT INTO users (id, email, name, kind, role, created_at) VALUES ('owner-alert', 'alert@example.test', 'Owner', 'HUMAN', 'ADMIN', ?)", [now]);
      await adapter.run("INSERT INTO projects (id, `key`, name, description, owner_id, created_at, updated_at) VALUES ('project-alert', 'ALT', 'Alerts', '', 'owner-alert', ?, ?)", [now, now]);
      await adapter.run("INSERT INTO phases (id, project_id, number, goal, is_active, created_at, updated_at) VALUES ('phase-alert', 'project-alert', 1, 'Goal', 1, ?, ?)", [now, now]);
      await adapter.run("INSERT INTO tasks (id, project_id, number, title, description, definition_of_done, status, creator_id, created_at, updated_at) VALUES ('task-alert', 'project-alert', 1, 'Task', '', '', 'TODO', 'owner-alert', ?, ?)", [now, now]);
      const insert = (id: string, column: "task_id" | "phase_id", value: string, key: string) => adapter.run(`INSERT INTO alert_deliveries (id, user_id, channel, item_id, item_type, ${column}, open_key, status, next_attempt_at, created_at, updated_at) VALUES (?, 'owner-alert', 'TELEGRAM', 'item', 'TYPE', ?, ?, 'DELIVERED', ?, ?, ?)`, [id, value, key, now, now, now]);
      await insert("old", "task_id", "task-alert", "open-1");
      // Simulate a crash after MySQL committed the first ALTER but before the ledger row was written.
      await adapter.run("ALTER TABLE phases ADD COLUMN work_version INTEGER NOT NULL DEFAULT 0", []);

      await runMigrations(adapter, driver);
      await insert("new", "phase_id", "phase-alert", "open-2");
      await assert.rejects(insert("again", "phase_id", "phase-alert", "open-2"), /UNIQUE|Duplicate/i);
      assert.deepEqual((await adapter.all<Record<string, unknown>>("SELECT id, task_id, phase_id, open_key FROM alert_deliveries ORDER BY id", [])).map((row) => ({ ...row })), [
        { id: "new", task_id: null, phase_id: "phase-alert", open_key: "open-2" }, { id: "old", task_id: "task-alert", phase_id: null, open_key: "open-1" },
      ]);
      await adapter.run("DELETE FROM phases WHERE id = 'phase-alert'", []);
      await adapter.run("DELETE FROM tasks WHERE id = 'task-alert'", []);
      assert.equal((await adapter.all("SELECT id FROM alert_deliveries", [])).length, 0);
    });
  });

  test(`unsafe and inconsistent migration states fail safely on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async (t) => {
    await t.test("a migration failure never writes its ledger entry", async () => {
      await withFixture(driver, async (adapter) => {
        const failingMigration: import("../src/db/database.js").Migration = {
          version: "test_partial_failure",
          async up(executor) {
            await executor.run("CREATE TABLE partial_migration_work (id VARCHAR(36) PRIMARY KEY)", []);
            throw new Error("injected migration failure");
          },
        };
        await assert.rejects(runMigrations(adapter, driver, [failingMigration]), /injected migration failure/);
        assert.equal(await adapter.get("SELECT 1 FROM schema_migrations WHERE version = ?", [failingMigration.version]), undefined);
      });
    });

    await t.test("destructive preflight reports every offending row and is not marked applied", async () => {
      await withFixture(driver, async (adapter) => {
        await createLegacyFixture(adapter, driver, false, true);
        await assert.rejects(runMigrations(adapter, driver), (error: Error) => {
          assert.match(error.message, /0003_expand_task_statuses/);
          assert.match(error.message, /task_id=task-1, project_id=project-1, status=CUSTOM_UNKNOWN/);
          assert.match(error.message, /task_id=task-2, project_id=project-1, status=ANOTHER_UNKNOWN/);
          return true;
        });
        assert.equal(await adapter.get("SELECT 1 FROM schema_migrations WHERE version = ?", ["0003_expand_task_statuses"]), undefined);
      });
    });

    await t.test("unknown migration version", async () => {
      await withFixture(driver, async (adapter) => {
        await adapter.run("CREATE TABLE schema_migrations (version VARCHAR(120) PRIMARY KEY, applied_at VARCHAR(30) NOT NULL)", []);
        await adapter.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", ["9999_unknown", "2026-01-01T00:00:00.000Z"]);
        await assert.rejects(runMigrations(adapter, driver), /unknown migration version.*9999_unknown/i);
      });
    });

    await t.test("non-contiguous migration history", async () => {
      await withFixture(driver, async (adapter) => {
        await adapter.run("CREATE TABLE schema_migrations (version VARCHAR(120) PRIMARY KEY, applied_at VARCHAR(30) NOT NULL)", []);
        await adapter.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [migrations[0]!.version, "2026-01-01T00:00:00.000Z"]);
        await adapter.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [migrations[2]!.version, "2026-01-01T00:00:00.000Z"]);
        await assert.rejects(runMigrations(adapter, driver), /inconsistent.*missing 0002_legacy_columns/i);
      });
    });
  });
}

for (const driver of ["sqlite", "mysql"] as const) {
  test(`merge delivery migration preserves authorization and persists execution on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async () => {
    await withFixture(driver, async (adapter) => {
      await createLegacyFixture(adapter, driver);
      const index = migrations.findIndex((migration) => migration.version === "0048_gate_merge_delivery");
      await runMigrations(adapter, driver, migrations.slice(0, index));
      await adapter.run("INSERT INTO task_gate_evidence (task_id, head_sha, required_checks, checks_json, required_artifact_types, approved_head_sha, approved_by_id, approved_at, merged_head_sha, merged_by_id, merged_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ["task-1", "a".repeat(40), '["CI"]', "[]", "[]", "a".repeat(40), "user-1", "2026-01-01", "a".repeat(40), "user-1", "2026-01-01", "2026-01-01"]);
      // Simulate MySQL's DDL auto-commit before a crash: the migration must be restartable.
      await adapter.run("ALTER TABLE task_gate_evidence ADD COLUMN delivery_json TEXT NULL", []);
      await runMigrations(adapter, driver);
      const legacy = await adapter.get("SELECT * FROM task_gate_evidence WHERE task_id = ?", ["task-1"]);
      assert.equal(legacy?.delivery_json, null);
      assert.equal(legacy?.merged_head_sha, "a".repeat(40));
      const { createRepositories } = await import("../src/infrastructure/repositories.js");
      const port: import("../src/infrastructure/repositories.js").DatabasePort = {
        dialect: driver,
        prepare: (sql) => ({ get: (...params) => adapter.get(sql, params), all: (...params) => adapter.all(sql, params), run: (...params) => adapter.run(sql, params) }),
        transaction: (work) => () => adapter.transaction(() => work()),
      };
      const gates = createRepositories(port).gates;
      const gate = (await gates.findByTask("task-1"))!;
      const checks = [{ name: "CI", status: "FAIL" as const, headSha: "a".repeat(40) }];
      const evidence = await gates.save({ ...gate, checks, requiredArtifactTypes: ["TEST_RESULT"] });
      assert.deepEqual([evidence.requiredChecks, evidence.checks, evidence.requiredArtifactTypes], [["CI"], checks, ["TEST_RESULT"]]);
      const delivery = { pullRequestUrl: "https://github.com/example/repo/pull/1", baseRef: "main", status: "FAILED" as const, error: "GITHUB_ERROR", confirmedAt: null };
      await gates.save({ ...gate, delivery });
      assert.deepEqual((await createRepositories(port).gates.findByTask("task-1"))?.delivery, delivery);
      const authorized = await gates.merge("task-1", "a".repeat(40), "user-1", "2026-01-02");
      assert.equal(authorized?.mergedAt, "2026-01-02");
      assert.deepEqual(authorized?.delivery, delivery);
    });
  });
}

for (const driver of ["sqlite", "mysql"] as const) {
  test(`automatic recovery migration keeps existing runs and can restart on ${driver}`, { skip: driver === "mysql" && !mysqlTestUrl }, async () => {
    await withFixture(driver, async (adapter) => {
      await createLegacyFixture(adapter, driver);
      await runMigrations(adapter, driver, migrations.slice(0, migrations.findIndex((migration) => migration.version === "0049_automatic_recovery")));
      const at = "2026-01-01T00:00:00.000Z";
      await adapter.run("INSERT INTO agent_runs (id, task_id, project_id, requested_by_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["run-1", "task-1", "project-1", "user-1", "IMPLEMENTATION", "PENDING", at, at]);
      // Simulate MySQL's DDL auto-commit before a crash.
      await adapter.run("ALTER TABLE users ADD COLUMN cooldown_until VARCHAR(30) NULL", []);
      await runMigrations(adapter, driver);
      const run = await adapter.get("SELECT * FROM agent_runs WHERE id = ?", ["run-1"]);
      assert.deepEqual([run?.status, run?.retry_at, Number(run?.retry_count), run?.repair_kind], ["PENDING", null, 0, null]);
    });
  });
}
