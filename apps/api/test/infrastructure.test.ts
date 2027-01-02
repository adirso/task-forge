import assert from "node:assert/strict";
import { test } from "node:test";
import { createUnitOfWork, type DatabasePort } from "../src/infrastructure/database.js";
import { createRepositories } from "../src/infrastructure/repositories.js";

test("unit of work exposes the complete repository set through the database port", async () => {
  let transactionCalls = 0;
  const database: DatabasePort = {
    dialect: "sqlite",
    prepare() { throw new Error("repository query should not run in this boundary test"); },
    transaction(callback) {
      return async () => { transactionCalls += 1; return callback(); };
    },
  };
  const result = await createUnitOfWork(database).run(async (repositories) => {
    assert.ok(repositories.users);
    assert.ok(repositories.projects);
    assert.ok(repositories.tasks);
    assert.ok(repositories.dependencies);
    assert.ok(repositories.search);
    assert.ok(repositories.reporting);
    return "committed";
  });
  assert.equal(result, "committed");
  assert.equal(transactionCalls, 1);
});

test("unit of work can persist a failure audit after the business transaction rolls back", async () => {
  let transactions = 0;
  const audit: string[] = [];
  const repositories = { activity: { record: async (event: { action: string }) => { audit.push(event.action); } } } as never;
  const database: DatabasePort = {
    dialect: "sqlite",
    prepare() { throw new Error("query should not run"); },
    transaction(callback) {
      return async () => {
        transactions += 1;
        if (transactions === 1) {
          await callback();
          throw new Error("business transaction rolled back");
        }
        return callback();
      };
    },
  };
  const unitOfWork = createUnitOfWork(database, repositories);
  await assert.rejects(() => unitOfWork.run(async () => { throw new Error("handoff failed"); }, async () => {
    await unitOfWork.run(async (r) => r.activity.record({ action: "automation.failed" }));
  }), /handoff failed/);
  assert.deepEqual(audit, ["automation.failed"]);
  assert.equal(transactions, 2);
});

test("reporting repository owns portable reporting queries and row mapping", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const database: DatabasePort = {
    dialect: "mysql",
    prepare(sql) {
      return {
        async get() { return undefined; },
        async run() { return { changes: 0 }; },
        async all(...params) {
          queries.push({ sql, params });
          if (sql.includes("COUNT(*) AS task_count")) return [{ project_id: "project-1", status: "TODO", task_count: "2" }];
          if (sql.includes("t.assignee_id = ? AND t.status NOT IN")) return [{ id: "task-1", number: 7, title: "Assigned", project_id: "project-1", status: "TODO", assignee_id: "agent-1", updated_at: "2026-08-22T10:00:00.000Z", project_key: "TAS", project_name: "Task Forge", assignee_name: "Agent" }];
          if (sql.includes("t.updated_at < ?")) return [{ id: "task-2", number: 8, title: "Stuck", project_id: "project-1", status: "IN_PROGRESS", assignee_id: "agent-1", updated_at: "2026-08-22T06:00:00.000Z", project_key: "TAS", project_name: "Task Forge", assignee_name: "Agent" }];
          if (sql.includes("t.assignee_id IN") && sql.includes("t.status = 'IN_PROGRESS'")) return [{ id: "task-2", number: 8, title: "Stuck", project_id: "project-1", status: "IN_PROGRESS", assignee_id: "agent-1", updated_at: "2026-08-22T06:00:00.000Z", project_key: "TAS", project_name: "Task Forge", assignee_name: "Agent" }];
          if (sql.includes("MAX(last_used_at)")) return [{ user_id: "agent-1", last_active_at: "2026-08-22T09:00:00.000Z" }];
          if (sql.includes("SUM(COALESCE(h.duration_seconds")) return [{ project_id: "project-1", total_seconds: 3600 }, { project_id: "project-2", total_seconds: 120 }];
          if (sql.includes("h.exited_at IS NULL")) return [{ project_id: "project-1", entered_at: "2026-08-22T11:30:00.000Z" }, { project_id: "project-2", entered_at: "2026-08-22T11:59:00.000Z" }];
          return [];
        },
      };
    },
    transaction(callback) { return callback; },
  };
  const reporting = createRepositories(database).reporting;
  assert.deepEqual(await reporting.countTasksByProject(["project-1"]), [{ projectId: "project-1", status: "TODO", count: 2 }]);
  assert.deepEqual(await reporting.trackedTimeByProject(["project-1", "project-2"], "2026-08-22T12:00:00.000Z"), [
    { projectId: "project-1", seconds: 5400 },
    { projectId: "project-2", seconds: 180 },
  ]);
  assert.equal((await reporting.listMyOpenTasks("agent-1", 30))[0]?.projectKey, "TAS");
  assert.equal((await reporting.listStuckTasks(["project-1"], "2026-08-22T08:00:00.000Z", 20))[0]?.title, "Stuck");
  assert.equal((await reporting.listAgentInProgressTasks(["agent-1"]))[0]?.assigneeId, "agent-1");
  assert.deepEqual(await reporting.listAgentLastActive(["agent-1"]), [{ agentId: "agent-1", lastActiveAt: "2026-08-22T09:00:00.000Z" }]);
  assert.ok(queries.every(({ sql }) => !sql.includes("? = 1 OR EXISTS")), "reporting queries must receive already-authorized project IDs");
  assert.ok(queries.some(({ sql, params }) => sql.includes("LIMIT 30") && params.length === 1), "MySQL-compatible limits are normalized before interpolation");
  assert.ok(queries.some(({ sql, params }) => sql.includes("LIMIT 20") && params.at(-1) === "2026-08-22T08:00:00.000Z"), "stuck-task limits do not use prepared placeholders");
  assert.ok(queries.some(({ sql }) => sql.includes("SUM(COALESCE(h.duration_seconds") && sql.includes("GROUP BY t.project_id")), "tracked time is aggregated in SQL");
});

test("claim repository rechecks source and dependency eligibility in the atomic update", async () => {
  for (const dialect of ["sqlite", "mysql"] as const) {
    const queries: Array<{ operation: "get" | "run" | "all"; sql: string; params: unknown[] }> = [];
    const database: DatabasePort = {
      dialect,
      prepare(sql) {
        return {
          async get(...params) {
            queries.push({ operation: "get", sql, params });
            if (sql.startsWith("SELECT id FROM projects WHERE id = ?")) return { id: "project-1" };
            if (sql.startsWith("SELECT t.id, t.status FROM tasks")) return { id: "task-49", status: "TODO" };
            if (sql.startsWith("SELECT id FROM tasks WHERE id = ?")) return { id: "task-49" };
            if (sql.startsWith("SELECT id, status, assignee_id FROM tasks WHERE id = ?")) return { id: "task-49", status: "TODO", assignee_id: null };
            if (sql.startsWith("SELECT * FROM tasks")) return { id: "task-49", project_id: "project-1", number: 49, title: "Ready work", description: "", definition_of_done: "", status: "IN_PROGRESS", priority: "HIGH", type: "BUG", assignee_id: null, creator_id: "owner-1", parent_id: null, branch: null, due_date: null, estimate_points: null, phase_id: null, pull_request_url: null, pull_request_title: null, pull_request_state: null, position: 0, created_at: "2026-08-22T00:00:00.000Z", updated_at: "2026-08-22T01:00:00.000Z" };
            return undefined;
          },
          async run(...params) { queries.push({ operation: "run", sql, params }); return { changes: 1 }; },
          async all(...params) { queries.push({ operation: "all", sql, params }); return []; },
        };
      },
      transaction(callback) { return callback; },
    };
    const claimed = await createRepositories(database).tasks.claimNext(
      "project-1",
      "agent-1",
      { sourceStatuses: ["BACKLOG", "TODO"], targetStatus: "IN_PROGRESS", dependencyResolutionStatuses: ["DONE", "CANCELLED"] },
    );
    assert.equal(claimed?.status, "IN_PROGRESS");
    const candidate = queries.find(({ operation, sql }) => operation === "get" && sql.startsWith("SELECT t.id, t.status FROM tasks"));
    const update = queries.find(({ operation, sql }) => operation === "run" && sql.startsWith("UPDATE tasks SET assignee_id"));
    assert.match(candidate?.sql ?? "", /t\.status IN \(\?, \?\)/);
    assert.match(candidate?.sql ?? "", /NOT EXISTS .*dependency\.status NOT IN \(\?, \?\)/);
    for (const query of [candidate, update]) {
      assert.match(query?.sql ?? "", /status = 'TODO' OR NOT EXISTS .*FROM issue_imports/);
    }
    assert.deepEqual(candidate?.params.slice(0, 5), ["project-1", "BACKLOG", "TODO", "DONE", "CANCELLED"]);
    assert.match(update?.sql ?? "", /project_id = \? AND status IN \(\?, \?\) AND assignee_id IS NULL/);
    assert.match(update?.sql ?? "", /NOT EXISTS .*dependency\.status NOT IN \(\?, \?\)/);
    assert.deepEqual(update?.params.slice(0, 2), ["agent-1", "IN_PROGRESS"]);
    assert.deepEqual(update?.params.slice(-2), ["DONE", "CANCELLED"]);
    if (dialect === "mysql") {
      assert.ok(queries.some(({ sql }) => sql.includes("FROM projects WHERE id = ? FOR UPDATE")));
      assert.ok(queries.some(({ sql }) => sql.includes("FROM tasks WHERE id = ? FOR UPDATE")));
      assert.match(update?.sql ?? "", /id IN \(SELECT claimable\.id FROM \(SELECT eligible\.id.*GROUP BY eligible\.id/);
    }
  }
});

test("agent-run repository enforces expiry, task-scoped claims, and lease-independent cancellation", async () => {
  const queries: Array<{ operation: string; sql: string; params: unknown[] }> = [];
  const database: DatabasePort = {
    dialect: "mysql",
    prepare(sql) {
      return {
        async get(...params) { queries.push({ operation: "get", sql, params }); return undefined; },
        async run(...params) { queries.push({ operation: "run", sql, params }); return { changes: 1 }; },
        async all(...params) { queries.push({ operation: "all", sql, params }); return []; },
      };
    },
    transaction(callback) { return callback; },
  };
  const runs = createRepositories(database).runs;
  await runs.expire("2026-08-24T10:00:00.000Z");
  const prior = [{ agentId: "author", provider: "North" }];
  await runs.claim("run-1", "runner-1", "2026-08-24T10:00:00.000Z", "2026-08-24T10:01:00.000Z", 2, prior);
  await runs.cancel("run-1", "2026-08-24T10:00:00.000Z", "operator stop");
  const runQueries = queries.filter(({ operation }) => operation === "run");
  const expiry = runQueries[0];
  assert.match(expiry?.sql ?? "", /status IN \('PENDING', 'RUNNING'\)/);
  const claim = queries.find(({ sql }) => sql.includes("attempt_count < max_attempts"));
  assert.match(claim?.sql ?? "", /status IN \('PENDING', 'FAILED'\)/);
  assert.equal(claim?.params[0], JSON.stringify(prior));
  assert.match(claim?.sql ?? "", /AND control_version = \?/);
  assert.match(claim?.sql ?? "", /executed_by_id = \?/);
  const cancel = queries.find(({ sql }) => sql.includes("status = 'CANCELLED'"));
  assert.match(cancel?.sql ?? "", /WHERE id = \? AND status IN \('PENDING', 'RUNNING', 'FAILED'\)/);
  assert.doesNotMatch(cancel?.sql?.split(" WHERE ")[1] ?? "", /lease_owner/);
});

test("gate repository persists SHA-bound evidence and conditional approvals", async () => {
  const queries: string[] = [];
  const database: DatabasePort = {
    dialect: "sqlite",
    prepare(sql) {
      return { async get(..._params) { queries.push(sql); if (sql.includes("AND head_sha = ?")) return { task_id: "task-1" }; if (sql.includes("COUNT(*) AS count")) return { count: 1 }; return undefined; }, async all(..._params) { queries.push(sql); return []; }, async run(..._params) { queries.push(sql); return { changes: 1 }; } };
    },
    transaction(callback) { return callback; },
  };
  const gate = createRepositories(database).gates;
  await gate.save({ taskId: "task-1", headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", requiredChecks: ["Quality"], requiredArtifactTypes: [], checks: [{ name: "Quality", status: "PASS", headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }], implementationRunId: null, implementationAgentId: null, approvals: [], approvedHeadSha: null, approvedById: null, approvedAt: null, mergedHeadSha: null, mergedById: null, mergedAt: null, updatedAt: "2026-08-24T12:00:00.000Z" });
  await gate.approve("task-1", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "codex-1", { requiredReviewerCount: 1, excludedReviewerId: "implementer-1", allowedReviewerIds: ["codex-1"] }, "2026-08-24T12:00:00.000Z");
  await gate.merge("task-1", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "owner-1", "2026-08-24T12:00:00.000Z");
  assert.ok(queries.some((sql) => sql.includes("head_sha = ?")));
  assert.ok(queries.some((sql) => sql.includes("approved_head_sha = ?")));
  assert.ok(queries.some((sql) => sql.includes("INSERT OR IGNORE INTO task_gate_approvals")));
  assert.ok(queries.some((sql) => sql.includes("reviewer_id <> ?") && sql.includes("reviewer_id IN (?)")));
});

test("large task pages use a bounded number of relationship queries", async () => {
  const queries: string[] = [];
  const taskRows = Array.from({ length: 75 }, (_, index) => ({
    id: `task-${String(index).padStart(3, "0")}`, project_id: "project-1", number: index + 1, title: `Task ${index + 1}`,
    description: "", definition_of_done: "", status: "TODO", priority: "MEDIUM", type: "FEATURE", assignee_id: null,
    creator_id: "owner-1", parent_id: null, branch: null, due_date: null, estimate_points: null, phase_id: null,
    pull_request_url: null, pull_request_title: null, pull_request_state: null, position: index,
    created_at: "2026-08-23T00:00:00.000Z", updated_at: "2026-08-23T00:00:00.000Z",
  }));
  const database: DatabasePort = {
    dialect: "sqlite",
    prepare(sql) {
      queries.push(sql);
      return {
        async get() { return undefined; },
        async run() { return { changes: 0 }; },
        async all() { return sql.startsWith("SELECT * FROM tasks WHERE") || sql.startsWith("SELECT t.*") ? taskRows.map((row) => ({ ...row, project_name: "Task Forge", project_key: "TAS", project_color: "#6554C0" })) : []; },
      };
    },
    transaction(callback) { return callback; },
  };
  const result = await createRepositories(database).tasks.listByProject("project-1", undefined, { limit: 100 });
  assert.equal(result.items.length, 75);
  assert.equal(result.page.hasMore, false);
  assert.ok(queries.length <= 6, `expected at most 6 queries for 75 tasks, received ${queries.length}`);
  assert.equal(queries.filter((sql) => sql.includes("task_id IN")).length, 4, "task relationships and durations are loaded in batches");
  queries.length = 0;
  const search = await createRepositories(database).search.searchAccessible({ actorId: "owner-1", isAdmin: true, query: "Task", page: { limit: 100 } });
  assert.equal(search.items.length, 75);
  assert.ok(queries.length <= 6, `expected at most 6 search queries for 75 tasks, received ${queries.length}`);
});
