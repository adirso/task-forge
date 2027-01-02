import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import Sqlite from "better-sqlite3";
import mysql, { type Pool, type PoolConnection, type ResultSetHeader } from "mysql2/promise";
import { DEFAULT_PROJECT_STATUSES, TASK_STATUSES } from "@taskforge/contracts";
import { config } from "../config.js";

export type DatabaseDriver = "sqlite" | "mysql";
export type Row = Record<string, unknown>;
export type RunResult = { changes: number };

export interface Executor {
  get<T extends Row>(sql: string, params: unknown[]): Promise<T | undefined>;
  all<T extends Row>(sql: string, params: unknown[]): Promise<T[]>;
  run(sql: string, params: unknown[]): Promise<RunResult>;
}

export interface Adapter extends Executor {
  transaction<T>(callback: (executor: Executor) => Promise<T>, options?: { immediate?: boolean }): Promise<T>;
  withMigrationLock<T>(callback: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function mysqlSql(sql: string) {
  return sql
    .replace(/INSERT OR IGNORE/gi, "INSERT IGNORE")
    .replace(/ COLLATE NOCASE/gi, "")
    .replace(/ON CONFLICT\(project_id, user_id\) DO UPDATE SET role = excluded\.role/gi, "ON DUPLICATE KEY UPDATE role = VALUES(role)");
}

function mysqlExecutor(connection: Pool | PoolConnection): Executor {
  const executor: Executor = {
    get: async <T extends Row>(sql: string, params: unknown[]): Promise<T | undefined> => {
      const [rows] = await connection.execute(mysqlSql(sql), params as never[]);
      return (rows as T[])[0];
    },
    all: async <T extends Row>(sql: string, params: unknown[]): Promise<T[]> => {
      const [rows] = await connection.execute(mysqlSql(sql), params as never[]);
      return rows as T[];
    },
    run: async (sql: string, params: unknown[]) => {
      const [result] = await connection.execute(mysqlSql(sql), params as never[]);
      return { changes: (result as ResultSetHeader).affectedRows ?? 0 };
    },
  };
  return executor;
}

export function createMysqlAdapter(url: string): Adapter {
  const pool = mysql.createPool({ uri: url, connectionLimit: 10, charset: "utf8mb4" });
  const executor = mysqlExecutor(pool);
  return {
    ...executor,
    async transaction<T>(callback: (transactionExecutor: Executor) => Promise<T>) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const result = await callback(mysqlExecutor(connection));
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    },
    async withMigrationLock<T>(callback: () => Promise<T>) {
      const connection = await pool.getConnection();
      try {
        const [rows] = await connection.execute("SELECT GET_LOCK(CONCAT('taskforge:', LEFT(SHA2(DATABASE(), 256), 48)), 30) AS acquired");
        if (Number((rows as Array<{ acquired: number }>)[0]?.acquired) !== 1) throw new Error("Timed out waiting for the TaskForge database migration lock");
        return await callback();
      } finally {
        await connection.execute("SELECT RELEASE_LOCK(CONCAT('taskforge:', LEFT(SHA2(DATABASE(), 256), 48)))");
        connection.release();
      }
    },
    async close() { await pool.end(); },
  };
}

export function createSqliteAdapter(databasePath: string): Adapter {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const sqlite = new Sqlite(databasePath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  const directExecutor: Executor = {
    async get<T extends Row>(sql: string, params: unknown[]) { return sqlite.prepare(sql).get(...params) as T | undefined; },
    async all<T extends Row>(sql: string, params: unknown[]) { return sqlite.prepare(sql).all(...params) as T[]; },
    async run(sql: string, params: unknown[]) { return { changes: sqlite.prepare(sql).run(...params).changes }; },
  };
  let queuedTransactions = 0;
  let transactionQueue = Promise.resolve();

  async function waitForTransactions() {
    if (queuedTransactions > 0) await transactionQueue;
  }

  return {
    async get<T extends Row>(sql: string, params: unknown[]) { await waitForTransactions(); return directExecutor.get<T>(sql, params); },
    async all<T extends Row>(sql: string, params: unknown[]) { await waitForTransactions(); return directExecutor.all<T>(sql, params); },
    async run(sql: string, params: unknown[]) { await waitForTransactions(); return directExecutor.run(sql, params); },
    async transaction<T>(callback: (transactionExecutor: Executor) => Promise<T>, options?: { immediate?: boolean }) {
      const previous = transactionQueue;
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      transactionQueue = previous.then(() => gate);
      queuedTransactions += 1;
      await previous;
      try {
        sqlite.exec(options?.immediate ? "BEGIN IMMEDIATE" : "BEGIN");
        const result = await callback(directExecutor);
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
        throw error;
      } finally {
        queuedTransactions -= 1;
        release();
      }
    },
    async withMigrationLock<T>(callback: () => Promise<T>) { return callback(); },
    async close() { sqlite.close(); },
  };
}

class Database {
  readonly dialect: DatabaseDriver;
  private adapter: Adapter;
  private readonly context = new AsyncLocalStorage<Executor>();
  private ready: Promise<void>;

  constructor() {
    this.dialect = config.databaseDriver;
    this.adapter = this.dialect === "mysql" ? createMysqlAdapter(config.databaseUrl!) : createSqliteAdapter(config.databasePath);
    this.ready = runMigrations(this.adapter, this.dialect);
  }

  prepare(sql: string) {
    return {
      get: async <T extends Row = Row>(...params: unknown[]) => { await this.ready; return (this.context.getStore() ?? this.adapter).get<T>(sql, params); },
      all: async <T extends Row = Row>(...params: unknown[]) => { await this.ready; return (this.context.getStore() ?? this.adapter).all<T>(sql, params); },
      run: async (...params: unknown[]) => { await this.ready; return (this.context.getStore() ?? this.adapter).run(sql, params); },
    };
  }

  transaction<T>(callback: () => Promise<T>) {
    return async () => {
      await this.ready;
      return this.adapter.transaction((executor) => this.context.run(executor, callback));
    };
  }

  async close() {
    try {
      await this.ready;
    } finally {
      await this.adapter.close();
    }
  }

  async reopen() {
    this.adapter = this.dialect === "mysql" ? createMysqlAdapter(config.databaseUrl!) : createSqliteAdapter(config.databasePath);
    this.ready = runMigrations(this.adapter, this.dialect);
    await this.ready;
  }
}

async function runStatements(executor: Executor, statements: string[]) {
  for (const statement of statements) await executor.run(statement, []);
}

const taskStatusSql = TASK_STATUSES.map((status) => `'${status}'`).join(", ");
const legacyTaskStatusSql = [...TASK_STATUSES.slice(0, 3), "READY_FOR_DEV", ...TASK_STATUSES.slice(3)].map((status) => `'${status}'`).join(", ");
const defaultAvailableStatuses = JSON.stringify(DEFAULT_PROJECT_STATUSES);
const legacyDefaultAvailableStatuses = defaultAvailableStatuses;
const legacyAvailableStatuses = JSON.stringify(["BACKLOG", "TODO", "IN_PROGRESS", "IN_REVIEW", "DONE"]);

const sqliteSchema = [
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT NOT NULL, password_hash TEXT, kind TEXT NOT NULL CHECK (kind IN ('HUMAN', 'AGENT')), role TEXT NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('ADMIN', 'MEMBER')), avatar_url TEXT, webhook_url TEXT, webhook_secret_ciphertext TEXT, webhook_secret_version INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, token_prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, token_ciphertext TEXT, permissions TEXT, expires_at TEXT, last_used_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash)`,
  `CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', repo_url TEXT, color TEXT NOT NULL DEFAULT '#6554C0', sort_order INTEGER NOT NULL DEFAULT 0, available_statuses TEXT NOT NULL DEFAULT '${defaultAvailableStatuses}', default_status TEXT NOT NULL DEFAULT 'TODO', owner_id TEXT NOT NULL REFERENCES users(id), next_task_number INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS project_members (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('OWNER', 'MEMBER')), created_at TEXT NOT NULL, PRIMARY KEY (project_id, user_id))`,
  `CREATE TABLE IF NOT EXISTS phases (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, number INTEGER NOT NULL, goal TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (project_id, number))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_phases_one_active ON phases(project_id) WHERE is_active = 1`,
  `CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, number INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', definition_of_done TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'TODO' CHECK (status IN (${taskStatusSql})), priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('LOW', 'MEDIUM', 'HIGH', 'URGENT')), type TEXT NOT NULL DEFAULT 'FEATURE' CHECK (type IN ('FEATURE', 'BUG', 'INFRA', 'UPDATE', 'SECURITY', 'DOCS', 'CHORE')), assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL, creator_id TEXT NOT NULL REFERENCES users(id), parent_id TEXT REFERENCES tasks(id) ON DELETE CASCADE, branch TEXT, due_date TEXT, estimate_points INTEGER, phase_id TEXT REFERENCES phases(id) ON DELETE SET NULL, pull_request_url TEXT, pull_request_title TEXT, pull_request_state TEXT, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (project_id, number))`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status, position)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_project_page ON tasks(project_id, status, position, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_updated_page ON tasks(updated_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)`,
  `CREATE TABLE IF NOT EXISTS tags (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL COLLATE NOCASE, created_at TEXT NOT NULL, UNIQUE (project_id, name))`,
  `CREATE TABLE IF NOT EXISTS task_tags (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY (task_id, tag_id))`,
  `CREATE INDEX IF NOT EXISTS idx_task_tags_tag_task ON task_tags(tag_id, task_id)`,
  `CREATE TABLE IF NOT EXISTS task_dependencies (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY (task_id, depends_on_task_id), CHECK (task_id <> depends_on_task_id))`,
  `CREATE INDEX IF NOT EXISTS idx_task_dependencies_dependency ON task_dependencies(depends_on_task_id, task_id)`,
  `CREATE TABLE IF NOT EXISTS task_status_history (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, status TEXT NOT NULL, entered_at TEXT NOT NULL, exited_at TEXT, duration_seconds INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_task_status_history_task ON task_status_history(task_id, entered_at, id)`,
  `CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE, actor_id TEXT NOT NULL REFERENCES users(id), action TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_activity_project_page ON activity(project_id, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_activity_task_page ON activity(task_id, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_activity_actor_page ON activity(actor_id, created_at, id)`,
  `CREATE TABLE IF NOT EXISTS security_audit_events (id TEXT PRIMARY KEY, action TEXT NOT NULL, outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'throttled')), ip_address TEXT NOT NULL, account TEXT, user_id TEXT REFERENCES users(id) ON DELETE SET NULL, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_security_audit_created ON security_audit_events(created_at, id)`,
  `CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE, type TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', read_at TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, read_at, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_notifications_user_page ON notifications(user_id, created_at, id)`,
  `CREATE TABLE IF NOT EXISTS task_updates (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, author_id TEXT NOT NULL REFERENCES users(id), body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_task_updates_task_created ON task_updates(task_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_task_updates_task_page ON task_updates(task_id, created_at, id)`,
  `CREATE TABLE IF NOT EXISTS task_attachments (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, file_name TEXT NOT NULL, mime_type TEXT NOT NULL, file_size INTEGER NOT NULL, storage_key TEXT NOT NULL UNIQUE, uploaded_by_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_task_attachments_task_created ON task_attachments(task_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS automations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, \`trigger\` TEXT NOT NULL, actor_type TEXT NOT NULL DEFAULT 'ANY', actor_id TEXT REFERENCES users(id) ON DELETE SET NULL, service TEXT, conditions TEXT NOT NULL, actions TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_automations_project ON automations(project_id, enabled)`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, event_type TEXT NOT NULL CHECK (event_type IN ('task.assigned', 'task.update_added', 'task.status_changed')), payload TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('PENDING', 'RETRYING', 'DELIVERED', 'FAILED')), attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, locked_until TEXT, last_attempt_at TEXT, delivered_at TEXT, failed_at TEXT, last_error TEXT, http_status INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at, locked_until)`,
  `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_agent ON webhook_deliveries(agent_id, created_at)`,
];

const mysqlSchema = [
  `CREATE TABLE IF NOT EXISTS users (id CHAR(36) PRIMARY KEY, email VARCHAR(320) UNIQUE, name VARCHAR(120) NOT NULL, password_hash VARCHAR(255), kind VARCHAR(16) NOT NULL CHECK (kind IN ('HUMAN', 'AGENT')), role VARCHAR(16) NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('ADMIN', 'MEMBER')), avatar_url TEXT, webhook_url TEXT, webhook_secret_ciphertext TEXT, webhook_secret_version INT NOT NULL DEFAULT 0, created_at VARCHAR(30) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS api_tokens (id CHAR(36) PRIMARY KEY, user_id CHAR(36) NOT NULL, name VARCHAR(120) NOT NULL, token_prefix VARCHAR(32) NOT NULL, token_hash CHAR(64) NOT NULL UNIQUE, token_ciphertext TEXT, permissions TEXT, expires_at VARCHAR(30), last_used_at VARCHAR(30), revoked_at VARCHAR(30), created_at VARCHAR(30) NOT NULL, INDEX idx_api_tokens_hash (token_hash), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS projects (id CHAR(36) PRIMARY KEY, \`key\` VARCHAR(8) NOT NULL UNIQUE, name VARCHAR(120) NOT NULL, description TEXT NOT NULL, repo_url TEXT, color CHAR(7) NOT NULL DEFAULT '#6554C0', sort_order INT NOT NULL DEFAULT 0, available_statuses VARCHAR(255) NOT NULL DEFAULT '${defaultAvailableStatuses}', default_status VARCHAR(20) NOT NULL DEFAULT 'TODO', owner_id CHAR(36) NOT NULL, next_task_number INT NOT NULL DEFAULT 1, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, INDEX idx_projects_sort_order (sort_order), FOREIGN KEY (owner_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS project_members (project_id CHAR(36) NOT NULL, user_id CHAR(36) NOT NULL, role VARCHAR(16) NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('OWNER', 'MEMBER')), created_at VARCHAR(30) NOT NULL, PRIMARY KEY (project_id, user_id), FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS phases (id CHAR(36) PRIMARY KEY, project_id CHAR(36) NOT NULL, number INT NOT NULL, goal TEXT NOT NULL, is_active TINYINT(1) NOT NULL DEFAULT 0, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, UNIQUE KEY uq_phase_number (project_id, number), FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS tasks (id CHAR(36) PRIMARY KEY, project_id CHAR(36) NOT NULL, number INT NOT NULL, title VARCHAR(240) NOT NULL, description TEXT NOT NULL, definition_of_done TEXT NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'TODO' CHECK (status IN (${taskStatusSql})), priority VARCHAR(16) NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('LOW', 'MEDIUM', 'HIGH', 'URGENT')), type VARCHAR(16) NOT NULL DEFAULT 'FEATURE' CHECK (type IN ('FEATURE', 'BUG', 'INFRA', 'UPDATE', 'SECURITY', 'DOCS', 'CHORE')), assignee_id CHAR(36), creator_id CHAR(36) NOT NULL, parent_id CHAR(36), branch VARCHAR(255), due_date VARCHAR(10), estimate_points INT, phase_id CHAR(36), pull_request_url TEXT, pull_request_title VARCHAR(240), pull_request_state VARCHAR(16), position INT NOT NULL DEFAULT 0, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, UNIQUE KEY uq_task_number (project_id, number), INDEX idx_tasks_project_status (project_id, status, position), INDEX idx_tasks_project_page (project_id, status, position, created_at, id), INDEX idx_tasks_updated_page (updated_at, id), INDEX idx_tasks_parent (parent_id), FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (assignee_id) REFERENCES users(id) ON DELETE SET NULL, FOREIGN KEY (creator_id) REFERENCES users(id), FOREIGN KEY (parent_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (phase_id) REFERENCES phases(id) ON DELETE SET NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS tags (id CHAR(36) PRIMARY KEY, project_id CHAR(36) NOT NULL, name VARCHAR(32) NOT NULL, created_at VARCHAR(30) NOT NULL, UNIQUE KEY uq_tag_name (project_id, name), FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS task_tags (task_id CHAR(36) NOT NULL, tag_id CHAR(36) NOT NULL, created_at VARCHAR(30) NOT NULL, PRIMARY KEY (task_id, tag_id), INDEX idx_task_tags_tag_task (tag_id, task_id), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS task_dependencies (task_id CHAR(36) NOT NULL, depends_on_task_id CHAR(36) NOT NULL, created_at VARCHAR(30) NOT NULL, PRIMARY KEY (task_id, depends_on_task_id), INDEX idx_task_dependencies_dependency (depends_on_task_id, task_id), CHECK (task_id <> depends_on_task_id), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (depends_on_task_id) REFERENCES tasks(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS task_status_history (id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, status VARCHAR(32) NOT NULL, entered_at VARCHAR(30) NOT NULL, exited_at VARCHAR(30), duration_seconds INT, INDEX idx_task_status_history_task (task_id, entered_at, id), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS activity (id CHAR(36) PRIMARY KEY, project_id CHAR(36) NOT NULL, task_id CHAR(36), actor_id CHAR(36) NOT NULL, action VARCHAR(80) NOT NULL, metadata TEXT NOT NULL, created_at VARCHAR(30) NOT NULL, INDEX idx_activity_project_page (project_id, created_at, id), INDEX idx_activity_task_page (task_id, created_at, id), INDEX idx_activity_actor_page (actor_id, created_at, id), FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (actor_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS security_audit_events (id CHAR(36) PRIMARY KEY, action VARCHAR(80) NOT NULL, outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('success', 'failure', 'throttled')), ip_address VARCHAR(160) NOT NULL, account VARCHAR(320), user_id CHAR(36), created_at VARCHAR(30) NOT NULL, INDEX idx_security_audit_created (created_at, id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS notifications (id CHAR(36) PRIMARY KEY, user_id CHAR(36) NOT NULL, project_id CHAR(36), task_id CHAR(36), type VARCHAR(60) NOT NULL, title VARCHAR(240) NOT NULL, message TEXT NOT NULL, read_at VARCHAR(30), created_at VARCHAR(30) NOT NULL, INDEX idx_notifications_user_unread (user_id, read_at, created_at), INDEX idx_notifications_user_page (user_id, created_at, id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS task_updates (id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, author_id CHAR(36) NOT NULL, body TEXT NOT NULL, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, INDEX idx_task_updates_task_created (task_id, created_at), INDEX idx_task_updates_task_page (task_id, created_at, id), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (author_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS task_attachments (id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, file_name VARCHAR(255) NOT NULL, mime_type VARCHAR(160) NOT NULL, file_size BIGINT NOT NULL, storage_key VARCHAR(255) NOT NULL UNIQUE, uploaded_by_id CHAR(36) NOT NULL, created_at VARCHAR(30) NOT NULL, INDEX idx_task_attachments_task_created (task_id, created_at), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (uploaded_by_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS automations (id CHAR(36) PRIMARY KEY, project_id CHAR(36) NOT NULL, name VARCHAR(120) NOT NULL, enabled TINYINT(1) NOT NULL DEFAULT 1, \`trigger\` VARCHAR(30) NOT NULL, actor_type VARCHAR(16) NOT NULL DEFAULT 'ANY', actor_id CHAR(36), service VARCHAR(80), conditions TEXT NOT NULL, actions TEXT NOT NULL, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, INDEX idx_automations_project (project_id, enabled), FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (id CHAR(36) PRIMARY KEY, agent_id CHAR(36) NOT NULL, task_id CHAR(36), event_type VARCHAR(40) NOT NULL CHECK (event_type IN ('task.assigned', 'task.update_added', 'task.status_changed')), payload JSON NOT NULL, status VARCHAR(16) NOT NULL CHECK (status IN ('PENDING', 'RETRYING', 'DELIVERED', 'FAILED')), attempt_count INT NOT NULL DEFAULT 0, next_attempt_at VARCHAR(30) NOT NULL, locked_until VARCHAR(30), last_attempt_at VARCHAR(30), delivered_at VARCHAR(30), failed_at VARCHAR(30), last_error VARCHAR(255), http_status INT, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, INDEX idx_webhook_deliveries_due (status, next_attempt_at, locked_until), INDEX idx_webhook_deliveries_agent (agent_id, created_at), FOREIGN KEY (agent_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

async function migrateSqliteTaskStatusCheck(executor: Executor, force = false, includeLegacyReady = false) {
  const table = await executor.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'", []);
  if (!force && table?.sql.includes("APPROVED") && table.sql.includes("PENDING_DECISION") && table.sql.includes("FAILED") && table.sql.includes("FIX_IN_PROGRESS")) return;
  if (force && !table?.sql.includes("READY_FOR_DEV")) return;
  await executor.run("DROP TABLE IF EXISTS tasks_status_migration", []);
  const statusSql = includeLegacyReady ? legacyTaskStatusSql : taskStatusSql;
  await executor.run(`CREATE TABLE tasks_status_migration (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, number INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', definition_of_done TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'TODO' CHECK (status IN (${statusSql})), priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('LOW', 'MEDIUM', 'HIGH', 'URGENT')), type TEXT NOT NULL DEFAULT 'FEATURE' CHECK (type IN ('FEATURE', 'BUG', 'INFRA', 'UPDATE', 'SECURITY', 'DOCS', 'CHORE')), assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL, creator_id TEXT NOT NULL REFERENCES users(id), parent_id TEXT REFERENCES tasks_status_migration(id) ON DELETE CASCADE, branch TEXT, due_date TEXT, estimate_points INTEGER, phase_id TEXT REFERENCES phases(id) ON DELETE SET NULL, pull_request_url TEXT, pull_request_title TEXT, pull_request_state TEXT, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (project_id, number))`, []);
  await executor.run("INSERT INTO tasks_status_migration (id, project_id, number, title, description, definition_of_done, status, priority, type, assignee_id, creator_id, parent_id, branch, due_date, estimate_points, phase_id, pull_request_url, pull_request_title, pull_request_state, position, created_at, updated_at) SELECT id, project_id, number, title, description, definition_of_done, status, priority, type, assignee_id, creator_id, parent_id, branch, due_date, estimate_points, phase_id, pull_request_url, pull_request_title, pull_request_state, position, created_at, updated_at FROM tasks", []);
  await executor.run("DROP TABLE tasks", []);
  await executor.run("ALTER TABLE tasks_status_migration RENAME TO tasks", []);
  await executor.run("CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status, position)", []);
  await executor.run("CREATE INDEX IF NOT EXISTS idx_tasks_project_page ON tasks(project_id, status, position, created_at, id)", []);
  await executor.run("CREATE INDEX IF NOT EXISTS idx_tasks_updated_page ON tasks(updated_at, id)", []);
  await executor.run("CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)", []);
  const violation = await executor.get<{ table: string; rowid: number; parent: string }>("PRAGMA foreign_key_check", []);
  if (violation) throw new Error(`Task status migration left a foreign key violation: table=${violation.table}, rowid=${violation.rowid}, parent=${violation.parent}`);
}

async function migrateMysqlTaskStatusCheck(executor: Executor, force = false, includeLegacyReady = false) {
  const checks = await executor.all<{ constraint_name: string; check_clause: string }>(`SELECT tc.CONSTRAINT_NAME AS constraint_name, cc.CHECK_CLAUSE AS check_clause FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME WHERE tc.CONSTRAINT_SCHEMA = DATABASE() AND tc.TABLE_NAME = 'tasks' AND tc.CONSTRAINT_TYPE = 'CHECK'`, []);
  const statusChecks = checks.filter((check) => /\bstatus\b/i.test(check.check_clause));
  if (!force && statusChecks.some((check) => check.check_clause.includes("APPROVED") && check.check_clause.includes("PENDING_DECISION") && check.check_clause.includes("FAILED") && check.check_clause.includes("FIX_IN_PROGRESS"))) return;
  if (force && !statusChecks.some((check) => check.check_clause.includes("READY_FOR_DEV"))) return;
  for (const check of statusChecks) {
    if (!/^[A-Za-z0-9_$]+$/.test(check.constraint_name)) throw new Error("Unsafe MySQL task status constraint name");
    await executor.run(`ALTER TABLE tasks DROP CHECK \`${check.constraint_name}\``, []);
  }
  const statusSql = includeLegacyReady ? legacyTaskStatusSql : taskStatusSql;
  await executor.run(`ALTER TABLE tasks ADD CONSTRAINT chk_tasks_status CHECK (status IN (${statusSql}))`, []);
}

async function migrateSqliteWebhookEventCheck(executor: Executor) {
  const table = await executor.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'webhook_deliveries'", []);
  if (!table || table.sql.includes("task.status_changed")) return;
  await executor.run("DROP TABLE IF EXISTS webhook_deliveries_migration", []);
  await executor.run("CREATE TABLE webhook_deliveries_migration (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, event_type TEXT NOT NULL CHECK (event_type IN ('task.assigned', 'task.update_added', 'task.status_changed')), payload TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('PENDING', 'RETRYING', 'DELIVERED', 'FAILED')), attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, locked_until TEXT, last_attempt_at TEXT, delivered_at TEXT, failed_at TEXT, last_error TEXT, http_status INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)", []);
  await executor.run("INSERT INTO webhook_deliveries_migration SELECT id, agent_id, task_id, event_type, payload, status, attempt_count, next_attempt_at, locked_until, last_attempt_at, delivered_at, failed_at, last_error, http_status, created_at, updated_at FROM webhook_deliveries", []);
  await executor.run("DROP TABLE webhook_deliveries", []);
  await executor.run("ALTER TABLE webhook_deliveries_migration RENAME TO webhook_deliveries", []);
  await executor.run("CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at, locked_until)", []);
  await executor.run("CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_agent ON webhook_deliveries(agent_id, created_at)", []);
}

async function migrateMysqlWebhookEventCheck(executor: Executor) {
  const checks = await executor.all<{ constraint_name: string; check_clause: string }>(`SELECT tc.CONSTRAINT_NAME AS constraint_name, cc.CHECK_CLAUSE AS check_clause FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME WHERE tc.CONSTRAINT_SCHEMA = DATABASE() AND tc.TABLE_NAME = 'webhook_deliveries' AND tc.CONSTRAINT_TYPE = 'CHECK'`, []);
  const eventChecks = checks.filter((check) => /event_type/i.test(check.check_clause));
  if (eventChecks.some((check) => check.check_clause.includes("task.status_changed"))) return;
  for (const check of eventChecks) {
    if (!/^[A-Za-z0-9_$]+$/.test(check.constraint_name)) throw new Error("Unsafe MySQL webhook event constraint name");
    await executor.run(`ALTER TABLE webhook_deliveries DROP CHECK \`${check.constraint_name}\``, []);
  }
  await executor.run("ALTER TABLE webhook_deliveries ADD CONSTRAINT chk_webhook_event_type CHECK (event_type IN ('task.assigned', 'task.update_added', 'task.status_changed'))", []);
}

async function allowIntegrationUsers(executor: Executor, dialect: DatabaseDriver) {
  const kinds = "'HUMAN', 'AGENT', 'INTEGRATION'";
  if (dialect === "mysql") {
    // MySQL auto-commits each ALTER, so a retry must tolerate a constraint that was already replaced.
    const checks = await executor.all<{ constraint_name: string; check_clause: string }>(`SELECT tc.CONSTRAINT_NAME AS constraint_name, cc.CHECK_CLAUSE AS check_clause FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME WHERE tc.CONSTRAINT_SCHEMA = DATABASE() AND tc.TABLE_NAME = 'users' AND tc.CONSTRAINT_TYPE = 'CHECK'`, []);
    const kindChecks = checks.filter((check) => /\bkind\b/i.test(check.check_clause));
    if (kindChecks.some((check) => check.check_clause.includes("INTEGRATION"))) return;
    for (const check of kindChecks) {
      if (!/^[A-Za-z0-9_$]+$/.test(check.constraint_name)) throw new Error("Unsafe MySQL user kind constraint name");
      await executor.run(`ALTER TABLE users DROP CHECK \`${check.constraint_name}\``, []);
    }
    await executor.run(`ALTER TABLE users ADD CONSTRAINT chk_users_kind CHECK (kind IN (${kinds}))`, []);
    return;
  }
  // SQLite cannot alter a CHECK, so rebuild the table from its own definition to keep every column.
  const table = await executor.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'", []);
  const oldCheck = "CHECK (kind IN ('HUMAN', 'AGENT'))";
  if (!table?.sql.includes(oldCheck)) return;
  const definition = table.sql.replace(oldCheck, `CHECK (kind IN (${kinds}))`).replace(/^CREATE TABLE\s+["`]?users["`]?/i, "CREATE TABLE users_kind_migration");
  await executor.run(definition, []);
  await executor.run("INSERT INTO users_kind_migration SELECT * FROM users", []);
  await executor.run("DROP TABLE users", []);
  await executor.run("ALTER TABLE users_kind_migration RENAME TO users", []);
  const violation = await executor.get<{ table: string; rowid: number; parent: string }>("PRAGMA foreign_key_check", []);
  if (violation) throw new Error(`User kind migration left a foreign key violation: table=${violation.table}, rowid=${violation.rowid}, parent=${violation.parent}`);
}

async function allowAllAgentRunKinds(executor: Executor, dialect: DatabaseDriver) {
  // 0010_agent_runs was edited after release, so databases that had already applied it only accept the first two kinds.
  const allowsAllKinds = (check: string) => check.includes("RE_REVIEW") && check.includes("FIX");
  const kinds = "'IMPLEMENTATION', 'REVIEW', 'RE_REVIEW', 'FIX'";
  if (dialect === "mysql") {
    const checks = await executor.all<{ constraint_name: string; check_clause: string }>(`SELECT tc.CONSTRAINT_NAME AS constraint_name, cc.CHECK_CLAUSE AS check_clause FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME WHERE tc.CONSTRAINT_SCHEMA = DATABASE() AND tc.TABLE_NAME = 'agent_runs' AND tc.CONSTRAINT_TYPE = 'CHECK'`, []);
    const kindChecks = checks.filter((check) => /\bkind\b/i.test(check.check_clause));
    if (kindChecks.some((check) => allowsAllKinds(check.check_clause))) return;
    for (const check of kindChecks) {
      if (!/^[A-Za-z0-9_$]+$/.test(check.constraint_name)) throw new Error("Unsafe MySQL agent run kind constraint name");
    }
    // One statement, so the table is never left without a kind constraint.
    const changes = [...kindChecks.map((check) => `DROP CHECK \`${check.constraint_name}\``), `ADD CONSTRAINT chk_agent_runs_kind CHECK (kind IN (${kinds}))`];
    await executor.run(`ALTER TABLE agent_runs ${changes.join(", ")}`, []);
    return;
  }
  // SQLite cannot alter a CHECK, so rebuild the table from its own definition to keep every column.
  const table = await executor.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'", []);
  const oldCheck = table?.sql.match(/CHECK\s*\(\s*kind\s+IN\s*\([^)]*\)\s*\)/i)?.[0];
  if (!table || !oldCheck || allowsAllKinds(oldCheck)) return;
  const indexes = await executor.all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_runs' AND sql IS NOT NULL", []);
  const definition = table.sql.replace(oldCheck, `CHECK (kind IN (${kinds}))`).replace(/^CREATE TABLE\s+["`]?agent_runs["`]?/i, "CREATE TABLE agent_runs_kind_migration");
  await executor.run(definition, []);
  await executor.run("INSERT INTO agent_runs_kind_migration SELECT * FROM agent_runs", []);
  await executor.run("DROP TABLE agent_runs", []);
  await executor.run("ALTER TABLE agent_runs_kind_migration RENAME TO agent_runs", []);
  await runStatements(executor, indexes.map((index) => index.sql));
  const violation = await executor.get<{ table: string; rowid: number; parent: string }>("PRAGMA foreign_key_check", []);
  if (violation) throw new Error(`Agent run kind migration left a foreign key violation: table=${violation.table}, rowid=${violation.rowid}, parent=${violation.parent}`);
}

async function tableExists(executor: Executor, dialect: DatabaseDriver, table: string) {
  if (dialect === "sqlite") return Boolean(await executor.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table]));
  return Number((await executor.get<{ count: number }>("SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?", [table]))?.count) > 0;
}

async function hasColumn(executor: Executor, dialect: DatabaseDriver, table: string, column: string) {
  if (dialect === "sqlite") return (await executor.all<{ name: string }>(`PRAGMA table_info(${table})`, [])).some((item) => item.name === column);
  return Number((await executor.get<{ count: number }>("SELECT COUNT(*) AS count FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?", [table, column]))?.count) > 0;
}

async function hasIndex(executor: Executor, dialect: DatabaseDriver, table: string, index: string) {
  if (dialect === "sqlite") return (await executor.all<{ name: string }>(`PRAGMA index_list(${table})`, [])).some((item) => item.name === index);
  return Number((await executor.get<{ count: number }>("SELECT COUNT(*) AS count FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?", [table, index]))?.count) > 0;
}

async function addLegacyColumns(executor: Executor, dialect: DatabaseDriver) {
  const columns: Array<[string, string, string, string]> = [
    ["projects", "sort_order", "INTEGER NOT NULL DEFAULT 0", "INT NOT NULL DEFAULT 0"],
    ["projects", "available_statuses", `TEXT NOT NULL DEFAULT '${defaultAvailableStatuses}'`, `VARCHAR(255) NOT NULL DEFAULT '${defaultAvailableStatuses}'`],
    ["projects", "default_status", "TEXT NOT NULL DEFAULT 'TODO'", "VARCHAR(20) NOT NULL DEFAULT 'TODO'"],
    ["tasks", "pull_request_url", "TEXT", "TEXT"],
    ["tasks", "pull_request_title", "TEXT", "VARCHAR(240)"],
    ["tasks", "pull_request_state", "TEXT", "VARCHAR(16)"],
    ["tasks", "phase_id", "TEXT", "CHAR(36)"],
    ["tasks", "type", "TEXT NOT NULL DEFAULT 'FEATURE'", "VARCHAR(16) NOT NULL DEFAULT 'FEATURE'"],
    ["api_tokens", "token_ciphertext", "TEXT", "TEXT"],
    ["api_tokens", "permissions", "TEXT", "TEXT"],
    ["users", "webhook_url", "TEXT", "TEXT"],
    ["users", "webhook_secret_ciphertext", "TEXT", "TEXT"],
    ["users", "webhook_secret_version", "INTEGER NOT NULL DEFAULT 0", "INT NOT NULL DEFAULT 0"],
  ];
  for (const [table, column, sqliteType, mysqlType] of columns) {
    if (!(await hasColumn(executor, dialect, table, column))) {
      await executor.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${dialect === "sqlite" ? sqliteType : mysqlType}`, []);
    }
  }
}

async function preflightTaskStatuses(executor: Executor, dialect: DatabaseDriver, allowLegacyReady = false) {
  if (!(await tableExists(executor, dialect, "tasks"))) return;
  const allowedStatuses = allowLegacyReady ? [...TASK_STATUSES, "READY_FOR_DEV"] : TASK_STATUSES;
  const placeholders = allowedStatuses.map(() => "?").join(", ");
  const invalid = await executor.all<{ id: string; project_id: string; status: string }>(`SELECT id, project_id, status FROM tasks WHERE status NOT IN (${placeholders}) ORDER BY project_id, id`, [...allowedStatuses]);
  if (invalid.length === 0) return;
  const rows = invalid.map((row) => `task_id=${row.id}, project_id=${row.project_id}, status=${row.status}`).join("; ");
  throw new Error(`Migration 0003_expand_task_statuses cannot change the task status constraint because unsupported status rows exist: ${rows}`);
}

async function removeReadyForDev(executor: Executor, dialect: DatabaseDriver) {
  if (await tableExists(executor, dialect, "tasks")) {
    await executor.run("UPDATE tasks SET status = 'TODO' WHERE status = 'READY_FOR_DEV'", []);
  }
  if (await tableExists(executor, dialect, "task_status_history")) {
    await executor.run("UPDATE task_status_history SET status = 'TODO' WHERE status = 'READY_FOR_DEV'", []);
  }
  if (await tableExists(executor, dialect, "projects")) {
    const projects = await executor.all<{ id: string; available_statuses: string; default_status: string }>("SELECT id, available_statuses, default_status FROM projects", []);
    for (const project of projects) {
      let statuses: string[];
      try {
        statuses = JSON.parse(project.available_statuses);
      } catch {
        statuses = [];
      }
      const filtered = statuses.filter((status) => status !== "READY_FOR_DEV");
      const nextStatuses = filtered.length > 0 ? filtered : ["TODO"];
      const defaultStatus = project.default_status === "READY_FOR_DEV" || !nextStatuses.includes(project.default_status) ? nextStatuses[0]! : project.default_status;
      await executor.run("UPDATE projects SET available_statuses = ?, default_status = ? WHERE id = ?", [JSON.stringify(nextStatuses), defaultStatus, project.id]);
    }
  }
  if (await tableExists(executor, dialect, "automations")) {
    const automations = await executor.all<{ id: string; conditions: string; actions: string }>("SELECT id, conditions, actions FROM automations", []);
    for (const automation of automations) {
      const replace = (value: string) => value.replaceAll('"READY_FOR_DEV"', '"TODO"');
      await executor.run("UPDATE automations SET conditions = ?, actions = ? WHERE id = ?", [replace(automation.conditions), replace(automation.actions), automation.id]);
    }
  }
}

const mysqlIndexes: Array<[string, string, string]> = [
  ["api_tokens", "idx_api_tokens_hash", "token_hash"],
  ["projects", "idx_projects_sort_order", "sort_order"],
  ["tasks", "idx_tasks_project_status", "project_id, status, position"],
  ["tasks", "idx_tasks_project_page", "project_id, status, position, created_at, id"],
  ["tasks", "idx_tasks_updated_page", "updated_at, id"],
  ["tasks", "idx_tasks_parent", "parent_id"],
  ["task_tags", "idx_task_tags_tag_task", "tag_id, task_id"],
  ["task_dependencies", "idx_task_dependencies_dependency", "depends_on_task_id, task_id"],
  ["activity", "idx_activity_project_page", "project_id, created_at, id"],
  ["activity", "idx_activity_task_page", "task_id, created_at, id"],
  ["activity", "idx_activity_actor_page", "actor_id, created_at, id"],
  ["notifications", "idx_notifications_user_unread", "user_id, read_at, created_at"],
  ["notifications", "idx_notifications_user_page", "user_id, created_at, id"],
  ["task_updates", "idx_task_updates_task_created", "task_id, created_at"],
  ["task_updates", "idx_task_updates_task_page", "task_id, created_at, id"],
  ["task_attachments", "idx_task_attachments_task_created", "task_id, created_at"],
  ["automations", "idx_automations_project", "project_id, enabled"],
  ["webhook_deliveries", "idx_webhook_deliveries_due", "status, next_attempt_at, locked_until"],
  ["webhook_deliveries", "idx_webhook_deliveries_agent", "agent_id, created_at"],
];

export type Migration = {
  version: string;
  up(executor: Executor, dialect: DatabaseDriver): Promise<void>;
  before?(adapter: Adapter, dialect: DatabaseDriver): Promise<void>;
  after?(adapter: Adapter, dialect: DatabaseDriver): Promise<void>;
};

export const LEGACY_MIGRATION_VERSIONS = [
  "20260821_workflow_status_storage",
  "20260821_workflow_system_default_guard",
  "20260822_task_statuses",
] as const;

export const migrations: readonly Migration[] = [
  {
    version: "0001_core_schema",
    async up(executor, dialect) {
      const schema = dialect === "mysql" ? mysqlSchema : sqliteSchema;
      await runStatements(executor, schema.filter((statement) => /^CREATE TABLE/i.test(statement)));
    },
  },
  {
    version: "0002_legacy_columns",
    up: addLegacyColumns,
  },
  {
    version: "0003_expand_task_statuses",
    before: async (adapter, dialect) => {
      await preflightTaskStatuses(adapter, dialect, true);
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = OFF", []);
    },
    async up(executor, dialect) {
      if (dialect === "sqlite") await migrateSqliteTaskStatusCheck(executor, false, true);
      else await migrateMysqlTaskStatusCheck(executor, false, true);
    },
    after: async (adapter, dialect) => {
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = ON", []);
    },
  },
  {
    version: "0004_project_status_defaults",
    async up(executor) {
      await executor.run("UPDATE projects SET available_statuses = ? WHERE available_statuses = ?", [legacyDefaultAvailableStatuses, legacyAvailableStatuses]);
    },
  },
  {
    version: "0005_query_indexes",
    async up(executor, dialect) {
      if (dialect === "sqlite") {
        await runStatements(executor, sqliteSchema.filter((statement) => /^CREATE (?:UNIQUE )?INDEX/i.test(statement)));
        return;
      }
      for (const [table, index, columns] of mysqlIndexes) {
        if (!(await hasIndex(executor, dialect, table, index))) await executor.run(`CREATE INDEX ${index} ON ${table} (${columns})`, []);
      }
    },
  },
  {
    version: "0006_security_audit_events",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS security_audit_events (id CHAR(36) PRIMARY KEY, action VARCHAR(80) NOT NULL, outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('success', 'failure', 'throttled')), ip_address VARCHAR(160) NOT NULL, account VARCHAR(320), user_id CHAR(36), created_at VARCHAR(30) NOT NULL, INDEX idx_security_audit_created (created_at, id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS security_audit_events (id TEXT PRIMARY KEY, action TEXT NOT NULL, outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'throttled')), ip_address TEXT NOT NULL, account TEXT, user_id TEXT REFERENCES users(id) ON DELETE SET NULL, created_at TEXT NOT NULL)", []);
      if (dialect === "sqlite") await executor.run("CREATE INDEX IF NOT EXISTS idx_security_audit_created ON security_audit_events(created_at, id)", []);
    },
  },
  {
    version: "0007_task_status_history",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS task_status_history (id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, status VARCHAR(32) NOT NULL, entered_at VARCHAR(30) NOT NULL, exited_at VARCHAR(30), duration_seconds INT, INDEX idx_task_status_history_task (task_id, entered_at, id), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS task_status_history (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, status TEXT NOT NULL, entered_at TEXT NOT NULL, exited_at TEXT, duration_seconds INTEGER)", []);
      if (dialect === "sqlite") await executor.run("CREATE INDEX IF NOT EXISTS idx_task_status_history_task ON task_status_history(task_id, entered_at, id)", []);
    },
  },
  {
    version: "0008_autonomous_workflow_statuses",
    before: async (adapter, dialect) => {
      await preflightTaskStatuses(adapter, dialect, true);
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = OFF", []);
    },
    async up(executor, dialect) {
      if (dialect === "sqlite") await migrateSqliteTaskStatusCheck(executor, false, true);
      else await migrateMysqlTaskStatusCheck(executor, false, true);
    },
    after: async (adapter, dialect) => {
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = ON", []);
    },
  },
  {
    version: "0009_status_changed_webhook_event",
    async up(executor, dialect) {
      if (dialect === "sqlite") await migrateSqliteWebhookEventCheck(executor);
      else await migrateMysqlWebhookEventCheck(executor);
    },
  },
  {
    version: "0010_agent_runs",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS agent_runs (id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, project_id CHAR(36) NOT NULL, requested_by_id CHAR(36) NOT NULL, kind VARCHAR(20) NOT NULL CHECK (kind IN ('IMPLEMENTATION', 'REVIEW', 'RE_REVIEW', 'FIX')), status VARCHAR(16) NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')), attempt_count INT NOT NULL DEFAULT 0, max_attempts INT NOT NULL DEFAULT 3, lease_owner VARCHAR(255), lease_expires_at VARCHAR(30), heartbeat_at VARCHAR(30), timeout_at VARCHAR(30), last_error TEXT, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, completed_at VARCHAR(30), INDEX idx_agent_runs_task (task_id, created_at), INDEX idx_agent_runs_lease (status, lease_expires_at), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (requested_by_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, requested_by_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL CHECK (kind IN ('IMPLEMENTATION', 'REVIEW', 'RE_REVIEW', 'FIX')), status TEXT NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')), attempt_count INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, lease_owner TEXT, lease_expires_at TEXT, heartbeat_at TEXT, timeout_at TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT)", []);
      if (dialect === "sqlite") {
        await executor.run("CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs(task_id, created_at)", []);
        await executor.run("CREATE INDEX IF NOT EXISTS idx_agent_runs_lease ON agent_runs(status, lease_expires_at)", []);
      }
    },
  },
  {
    version: "0011_task_gate_evidence",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS task_gate_evidence (task_id CHAR(36) PRIMARY KEY, head_sha CHAR(64) NOT NULL, required_checks JSON NOT NULL, checks_json JSON NOT NULL, approved_head_sha CHAR(64), approved_by_id CHAR(36), approved_at VARCHAR(30), merged_head_sha CHAR(64), merged_by_id CHAR(36), merged_at VARCHAR(30), updated_at VARCHAR(30) NOT NULL, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (approved_by_id) REFERENCES users(id) ON DELETE SET NULL, FOREIGN KEY (merged_by_id) REFERENCES users(id) ON DELETE SET NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS task_gate_evidence (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, head_sha TEXT NOT NULL, required_checks TEXT NOT NULL, checks_json TEXT NOT NULL, approved_head_sha TEXT, approved_by_id TEXT REFERENCES users(id) ON DELETE SET NULL, approved_at TEXT, merged_head_sha TEXT, merged_by_id TEXT REFERENCES users(id) ON DELETE SET NULL, merged_at TEXT, updated_at TEXT NOT NULL)", []);
    },
  },
  {
    version: "0012_task_findings",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS task_findings (id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, run_id CHAR(36), author_id CHAR(36) NOT NULL, severity VARCHAR(2) NOT NULL CHECK (severity IN ('P0','P1','P2','P3')), title VARCHAR(255) NOT NULL, body TEXT NOT NULL, file_path VARCHAR(1024), line_number INT, disposition VARCHAR(16) NOT NULL CHECK (disposition IN ('OPEN','ACCEPTED','FIX_NEEDED','DEFERRED','REJECTED','ESCALATED')), disposition_by_id CHAR(36), disposition_reason TEXT, decision_owner_id CHAR(36), due_at VARCHAR(30), created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, INDEX idx_task_findings_task (task_id, created_at), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE SET NULL, FOREIGN KEY (author_id) REFERENCES users(id), FOREIGN KEY (disposition_by_id) REFERENCES users(id) ON DELETE SET NULL, FOREIGN KEY (decision_owner_id) REFERENCES users(id) ON DELETE SET NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS task_findings (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL, author_id TEXT NOT NULL REFERENCES users(id), severity TEXT NOT NULL CHECK (severity IN ('P0','P1','P2','P3')), title TEXT NOT NULL, body TEXT NOT NULL, file_path TEXT, line_number INTEGER, disposition TEXT NOT NULL CHECK (disposition IN ('OPEN','ACCEPTED','FIX_NEEDED','DEFERRED','REJECTED','ESCALATED')), disposition_by_id TEXT REFERENCES users(id) ON DELETE SET NULL, disposition_reason TEXT, decision_owner_id TEXT REFERENCES users(id) ON DELETE SET NULL, due_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)", []);
      if (dialect === "sqlite") await executor.run("CREATE INDEX IF NOT EXISTS idx_task_findings_task ON task_findings(task_id, created_at)", []);
    },
  },
  {
    version: "0013_project_local_repo_path",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql" ? "ALTER TABLE projects ADD COLUMN local_repo_path VARCHAR(2048) NULL" : "ALTER TABLE projects ADD COLUMN local_repo_path TEXT", []);
    },
  },
  {
    version: "0014_agent_logs",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS agent_logs (id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, run_id CHAR(36), provider VARCHAR(64) NOT NULL, stream VARCHAR(16) NOT NULL CHECK (stream IN ('stdout', 'stderr', 'system', 'callback')), category VARCHAR(16) NOT NULL CHECK (category IN ('output', 'progress', 'tool', 'callback', 'lifecycle')), `sequence` INT NOT NULL, event_id VARCHAR(180) UNIQUE, content TEXT NOT NULL, created_at VARCHAR(30) NOT NULL, INDEX idx_agent_logs_task_page (task_id, created_at, id), INDEX idx_agent_logs_run_sequence (run_id, `sequence`), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE SET NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS agent_logs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL, provider TEXT NOT NULL, stream TEXT NOT NULL CHECK (stream IN ('stdout', 'stderr', 'system', 'callback')), category TEXT NOT NULL CHECK (category IN ('output', 'progress', 'tool', 'callback', 'lifecycle')), `sequence` INTEGER NOT NULL, event_id TEXT UNIQUE, content TEXT NOT NULL, created_at TEXT NOT NULL)", []);
      if (dialect === "sqlite") {
        await executor.run("CREATE INDEX IF NOT EXISTS idx_agent_logs_task_page ON agent_logs(task_id, created_at, id)", []);
        await executor.run("CREATE INDEX IF NOT EXISTS idx_agent_logs_run_sequence ON agent_logs(run_id, `sequence`)", []);
      }
    },
  },
  {
    version: "0015_fix_in_progress_status",
    before: async (adapter, dialect) => {
      await preflightTaskStatuses(adapter, dialect, true);
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = OFF", []);
    },
    async up(executor, dialect) {
      if (dialect === "sqlite") await migrateSqliteTaskStatusCheck(executor, false, true);
      else await migrateMysqlTaskStatusCheck(executor, false, true);
    },
    after: async (adapter, dialect) => {
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = ON", []);
    },
  },
  {
    version: "0016_remove_ready_for_dev_status",
    before: async (adapter, dialect) => {
      await removeReadyForDev(adapter, dialect);
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = OFF", []);
    },
    async up(executor, dialect) {
      if (dialect === "sqlite") await migrateSqliteTaskStatusCheck(executor, true);
      else await migrateMysqlTaskStatusCheck(executor, true);
    },
    after: async (adapter, dialect) => {
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = ON", []);
    },
  },
  {
    version: "0017_project_agent_workflow",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE projects ADD COLUMN agent_workflow JSON NULL"
        : "ALTER TABLE projects ADD COLUMN agent_workflow TEXT NULL", []);
    },
  },
  {
    version: "0018_project_hidden_empty_statuses",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE projects ADD COLUMN hidden_empty_statuses TEXT NULL"
        : "ALTER TABLE projects ADD COLUMN hidden_empty_statuses TEXT NULL", []);
      const projects = await executor.all<{ id: string; available_statuses: string }>("SELECT id, available_statuses FROM projects", []);
      for (const project of projects) {
        let statuses: string[] = [];
        try { const parsed = JSON.parse(project.available_statuses); if (Array.isArray(parsed)) statuses = parsed.filter((status): status is string => typeof status === "string"); } catch { /* Use the shipped default below. */ }
        if (!statuses.length) statuses = [...DEFAULT_PROJECT_STATUSES];
        await executor.run("UPDATE projects SET hidden_empty_statuses = ? WHERE id = ?", [JSON.stringify(statuses), project.id]);
      }
    },
  },
  {
    version: "0019_agent_run_handoffs",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS agent_run_handoffs (run_id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, branch VARCHAR(2048), head_sha CHAR(64), branch_published BOOLEAN NOT NULL DEFAULT FALSE, pull_request_url VARCHAR(2048), pull_request_title VARCHAR(255), pull_request_state VARCHAR(16), status VARCHAR(16) NOT NULL CHECK (status IN ('PENDING','PUBLISHED','FAILED')), last_error TEXT, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS agent_run_handoffs (run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, branch TEXT, head_sha TEXT, branch_published INTEGER NOT NULL DEFAULT 0, pull_request_url TEXT, pull_request_title TEXT, pull_request_state TEXT, status TEXT NOT NULL CHECK (status IN ('PENDING','PUBLISHED','FAILED')), last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)", []);
    },
  },
  {
    version: "0020_delivery_monitor_checkpoints",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS delivery_monitor_checkpoints (run_id CHAR(36) NOT NULL, task_id CHAR(36) NOT NULL, pull_request_url VARCHAR(2048) NOT NULL, `cursor` TEXT, etag VARCHAR(512), last_state VARCHAR(16), observed_at VARCHAR(30), retry_count INT NOT NULL DEFAULT 0, next_attempt_at VARCHAR(30), last_error TEXT, updated_at VARCHAR(30) NOT NULL, PRIMARY KEY (run_id, task_id, pull_request_url(255)), INDEX idx_delivery_monitor_checkpoint_due (next_attempt_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS delivery_monitor_checkpoints (run_id TEXT NOT NULL, task_id TEXT NOT NULL, pull_request_url TEXT NOT NULL, cursor TEXT, etag TEXT, last_state TEXT, observed_at TEXT, retry_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (run_id, task_id, pull_request_url))", []);
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS delivery_monitor_leases (run_id CHAR(36) PRIMARY KEY, owner_id VARCHAR(255) NOT NULL, acquired_at VARCHAR(30) NOT NULL, expires_at VARCHAR(30) NOT NULL, INDEX idx_delivery_monitor_lease_expiry (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS delivery_monitor_leases (run_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL)", []);
    },
  },
  {
    version: "0021_project_merge_target",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE projects ADD COLUMN merge_target VARCHAR(10) NOT NULL DEFAULT 'main' CHECK (merge_target IN ('main','phase'))"
        : "ALTER TABLE projects ADD COLUMN merge_target TEXT NOT NULL DEFAULT 'main' CHECK (merge_target IN ('main','phase'))", []);
    },
  },
  {
    version: "0022_phase_branch_name",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql" ? "ALTER TABLE phases ADD COLUMN branch_name VARCHAR(255) NULL" : "ALTER TABLE phases ADD COLUMN branch_name TEXT NULL", []);
    },
  },
  {
    version: "0023_agent_cycle_grants",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS agent_cycle_grants (task_id CHAR(36) NOT NULL, prior_count INT NOT NULL, new_limit INT NOT NULL, request_id VARCHAR(180) NOT NULL UNIQUE, smithy_event_id VARCHAR(180) NOT NULL, actor_id CHAR(36) NOT NULL, created_at VARCHAR(30) NOT NULL, PRIMARY KEY (task_id, prior_count), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (actor_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS agent_cycle_grants (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, prior_count INTEGER NOT NULL, new_limit INTEGER NOT NULL, request_id TEXT NOT NULL UNIQUE, smithy_event_id TEXT NOT NULL, actor_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY (task_id, prior_count))", []);
    },
  },
  {
    version: "0024_agent_run_credentials",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE IF NOT EXISTS agent_run_credentials (run_id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, project_id CHAR(36) NOT NULL, user_id CHAR(36) NOT NULL, run_attempt INT NOT NULL, token_prefix VARCHAR(32) NOT NULL, token_hash CHAR(64) NOT NULL UNIQUE, token_ciphertext TEXT NOT NULL, permissions TEXT NOT NULL, expires_at VARCHAR(30) NOT NULL, last_used_at VARCHAR(30), revoked_at VARCHAR(30), created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, INDEX idx_agent_run_credentials_hash (token_hash), INDEX idx_agent_run_credentials_expiry (expires_at), FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE IF NOT EXISTS agent_run_credentials (run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, run_attempt INTEGER NOT NULL, token_prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, token_ciphertext TEXT NOT NULL, permissions TEXT NOT NULL, expires_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)", []);
      if (dialect === "sqlite") {
        await executor.run("CREATE INDEX IF NOT EXISTS idx_agent_run_credentials_hash ON agent_run_credentials(token_hash)", []);
        await executor.run("CREATE INDEX IF NOT EXISTS idx_agent_run_credentials_expiry ON agent_run_credentials(expires_at)", []);
      }
    },
  },
  {
    version: "0025_project_dependency_resolution_statuses",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE projects ADD COLUMN dependency_resolution_statuses VARCHAR(64) NOT NULL DEFAULT '[\"DONE\",\"CANCELLED\"]'"
        : "ALTER TABLE projects ADD COLUMN dependency_resolution_statuses TEXT NOT NULL DEFAULT '[\"DONE\",\"CANCELLED\"]'", []);
    },
  },
  {
    version: "0026_independent_review_policy",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE projects ADD COLUMN review_policy JSON NULL"
        : "ALTER TABLE projects ADD COLUMN review_policy TEXT NULL", []);
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE agent_runs ADD COLUMN executed_by_id CHAR(36) NULL"
        : "ALTER TABLE agent_runs ADD COLUMN executed_by_id TEXT NULL REFERENCES users(id)", []);
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE task_gate_evidence ADD COLUMN implementation_run_id CHAR(36) NULL"
        : "ALTER TABLE task_gate_evidence ADD COLUMN implementation_run_id TEXT NULL REFERENCES agent_runs(id)", []);
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE task_gate_evidence ADD COLUMN implementation_agent_id CHAR(36) NULL"
        : "ALTER TABLE task_gate_evidence ADD COLUMN implementation_agent_id TEXT NULL REFERENCES users(id)", []);
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE task_gate_approvals (task_id CHAR(36) NOT NULL, head_sha CHAR(64) NOT NULL, reviewer_id CHAR(36) NOT NULL, approved_at VARCHAR(30) NOT NULL, PRIMARY KEY (task_id, head_sha, reviewer_id), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (reviewer_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE task_gate_approvals (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, head_sha TEXT NOT NULL, reviewer_id TEXT NOT NULL REFERENCES users(id), approved_at TEXT NOT NULL, PRIMARY KEY (task_id, head_sha, reviewer_id))", []);
      await executor.run(dialect === "mysql"
        ? "INSERT IGNORE INTO task_gate_approvals (task_id, head_sha, reviewer_id, approved_at) SELECT task_id, approved_head_sha, approved_by_id, approved_at FROM task_gate_evidence WHERE approved_head_sha IS NOT NULL AND approved_by_id IS NOT NULL AND approved_at IS NOT NULL"
        : "INSERT OR IGNORE INTO task_gate_approvals (task_id, head_sha, reviewer_id, approved_at) SELECT task_id, approved_head_sha, approved_by_id, approved_at FROM task_gate_evidence WHERE approved_head_sha IS NOT NULL AND approved_by_id IS NOT NULL AND approved_at IS NOT NULL", []);
    },
  },
  {
    version: "0027_agent_run_interventions",
    async up(executor, dialect) {
      const columns = dialect === "mysql"
        ? [
            "ADD COLUMN control_state VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'",
            "ADD COLUMN control_version INT NOT NULL DEFAULT 0",
            "ADD COLUMN assigned_agent_id CHAR(36) NULL",
            "ADD COLUMN input_request TEXT NULL",
            "ADD COLUMN input_response TEXT NULL",
            "ADD COLUMN input_requested_at VARCHAR(30) NULL",
            "ADD COLUMN input_answered_at VARCHAR(30) NULL",
            "ADD COLUMN takeover_by_id CHAR(36) NULL",
          ]
        : [
            "ADD COLUMN control_state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (control_state IN ('ACTIVE','PAUSED','WAITING_FOR_INPUT','HUMAN_TAKEOVER'))",
            "ADD COLUMN control_version INTEGER NOT NULL DEFAULT 0",
            "ADD COLUMN assigned_agent_id TEXT NULL REFERENCES users(id)",
            "ADD COLUMN input_request TEXT NULL",
            "ADD COLUMN input_response TEXT NULL",
            "ADD COLUMN input_requested_at TEXT NULL",
            "ADD COLUMN input_answered_at TEXT NULL",
            "ADD COLUMN takeover_by_id TEXT NULL REFERENCES users(id)",
          ];
      for (const column of columns) await executor.run(`ALTER TABLE agent_runs ${column}`, []);
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE agent_run_interventions (request_id VARCHAR(180) PRIMARY KEY, run_id CHAR(36) NOT NULL, actor_id CHAR(36) NOT NULL, action VARCHAR(24) NOT NULL, payload_hash CHAR(64) NOT NULL, result_version INT NOT NULL, created_at VARCHAR(30) NOT NULL, INDEX idx_run_interventions_run (run_id, created_at), FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE, FOREIGN KEY (actor_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE agent_run_interventions (request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE, actor_id TEXT NOT NULL REFERENCES users(id), action TEXT NOT NULL, payload_hash TEXT NOT NULL, result_version INTEGER NOT NULL, created_at TEXT NOT NULL)", []);
      if (dialect === "sqlite") await executor.run("CREATE INDEX idx_run_interventions_run ON agent_run_interventions(run_id, created_at)", []);
    },
  },
  {
    version: "0028_agent_capability_profiles",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE users ADD COLUMN capability_profile JSON NULL"
        : "ALTER TABLE users ADD COLUMN capability_profile TEXT NULL", []);
    },
  },
  {
    version: "0029_agent_plans",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE agent_plans (id CHAR(36) PRIMARY KEY, task_id CHAR(36) NOT NULL, source_run_id CHAR(36) NOT NULL, version INT NOT NULL, status VARCHAR(16) NOT NULL, summary TEXT NOT NULL, risks JSON NOT NULL, acceptance_evidence JSON NOT NULL, requires_approval BOOLEAN NOT NULL DEFAULT TRUE, items JSON NOT NULL, created_task_ids JSON NOT NULL, idempotency_key VARCHAR(180) NOT NULL, proposed_by_id CHAR(36) NOT NULL, reviewed_by_id CHAR(36) NULL, review_comment TEXT NULL, created_at VARCHAR(30) NOT NULL, reviewed_at VARCHAR(30) NULL, UNIQUE KEY uq_agent_plans_task_version (task_id, version), UNIQUE KEY uq_agent_plans_run_request (source_run_id, idempotency_key), INDEX idx_agent_plans_task (task_id, version), FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (source_run_id) REFERENCES agent_runs(id) ON DELETE CASCADE, FOREIGN KEY (proposed_by_id) REFERENCES users(id), FOREIGN KEY (reviewed_by_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE agent_plans (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, source_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE, version INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('PROPOSED','APPROVED','REJECTED')), summary TEXT NOT NULL, risks TEXT NOT NULL, acceptance_evidence TEXT NOT NULL, requires_approval INTEGER NOT NULL DEFAULT 1, items TEXT NOT NULL, created_task_ids TEXT NOT NULL, idempotency_key TEXT NOT NULL, proposed_by_id TEXT NOT NULL REFERENCES users(id), reviewed_by_id TEXT NULL REFERENCES users(id), review_comment TEXT NULL, created_at TEXT NOT NULL, reviewed_at TEXT NULL, UNIQUE (task_id, version), UNIQUE (source_run_id, idempotency_key))", []);
      if (dialect === "sqlite") await executor.run("CREATE INDEX idx_agent_plans_task ON agent_plans(task_id, version)", []);
    },
  },
  {
    version: "0030_agent_context_packs",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE agent_runs ADD COLUMN context_pack_version INT NOT NULL DEFAULT 0"
        : "ALTER TABLE agent_runs ADD COLUMN context_pack_version INTEGER NOT NULL DEFAULT 0", []);
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE agent_runs ADD COLUMN context_pack_fingerprint CHAR(64) NULL"
        : "ALTER TABLE agent_runs ADD COLUMN context_pack_fingerprint TEXT NULL", []);
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE agent_context_packs (id CHAR(36) PRIMARY KEY, run_id CHAR(36) NOT NULL, task_id CHAR(36) NOT NULL, project_id CHAR(36) NOT NULL, version INT NOT NULL, fingerprint CHAR(64) NOT NULL, content JSON NOT NULL, refreshed_from_version INT NULL, refresh_reason VARCHAR(24) NOT NULL, created_by_id CHAR(36) NOT NULL, created_at VARCHAR(30) NOT NULL, UNIQUE KEY uq_agent_context_packs_run_version (run_id, version), INDEX idx_agent_context_packs_task (task_id, created_at), FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (created_by_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE agent_context_packs (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, version INTEGER NOT NULL, fingerprint TEXT NOT NULL, content TEXT NOT NULL, refreshed_from_version INTEGER NULL, refresh_reason TEXT NOT NULL CHECK (refresh_reason IN ('INITIAL','EXPLICIT_REFRESH')), created_by_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, UNIQUE (run_id, version))", []);
      if (dialect === "sqlite") await executor.run("CREATE INDEX idx_agent_context_packs_task ON agent_context_packs(task_id, created_at)", []);
    },
  },
  {
    version: "0031_agent_usage_budgets",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE agent_usage_events (id CHAR(36) PRIMARY KEY, run_id CHAR(36) NOT NULL, task_id CHAR(36) NOT NULL, phase_id CHAR(36) NULL, project_id CHAR(36) NOT NULL, event_id VARCHAR(180) NOT NULL, provider VARCHAR(64) NOT NULL, model VARCHAR(120) NOT NULL, input_tokens BIGINT NOT NULL DEFAULT 0, output_tokens BIGINT NOT NULL DEFAULT 0, cost_micros BIGINT NOT NULL DEFAULT 0, tool_calls BIGINT NOT NULL DEFAULT 0, runtime_ms BIGINT NOT NULL DEFAULT 0, is_retry BOOLEAN NOT NULL DEFAULT FALSE, is_forced_cycle BOOLEAN NOT NULL DEFAULT FALSE, created_at VARCHAR(30) NOT NULL, UNIQUE KEY uq_agent_usage_run_event (run_id, event_id), INDEX idx_agent_usage_project (project_id, created_at), INDEX idx_agent_usage_task (task_id, created_at), INDEX idx_agent_usage_phase (phase_id, created_at), FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (phase_id) REFERENCES phases(id) ON DELETE SET NULL, FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE agent_usage_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, phase_id TEXT NULL REFERENCES phases(id) ON DELETE SET NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, event_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost_micros INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, runtime_ms INTEGER NOT NULL DEFAULT 0, is_retry INTEGER NOT NULL DEFAULT 0, is_forced_cycle INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE (run_id, event_id))", []);
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE agent_budgets (id CHAR(36) PRIMARY KEY, project_id CHAR(36) NOT NULL, scope_type VARCHAR(12) NOT NULL, scope_id CHAR(36) NOT NULL, action VARCHAR(8) NOT NULL, limits_json JSON NOT NULL, created_at VARCHAR(30) NOT NULL, updated_at VARCHAR(30) NOT NULL, UNIQUE KEY uq_agent_budget_scope (scope_type, scope_id), INDEX idx_agent_budgets_project (project_id), FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE agent_budgets (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, scope_type TEXT NOT NULL CHECK (scope_type IN ('PROJECT','PHASE','TASK')), scope_id TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('WARN','PAUSE','BLOCK')), limits_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (scope_type, scope_id))", []);
      if (dialect === "sqlite") {
        await executor.run("CREATE INDEX idx_agent_usage_project ON agent_usage_events(project_id, created_at)", []);
        await executor.run("CREATE INDEX idx_agent_usage_task ON agent_usage_events(task_id, created_at)", []);
        await executor.run("CREATE INDEX idx_agent_usage_phase ON agent_usage_events(phase_id, created_at)", []);
        await executor.run("CREATE INDEX idx_agent_budgets_project ON agent_budgets(project_id)", []);
      }
    },
  },
  {
    version: "0032_agent_artifacts",
    async up(executor, dialect) {
      await executor.run(dialect === "mysql"
        ? "ALTER TABLE task_gate_evidence ADD COLUMN required_artifact_types JSON NULL"
        : "ALTER TABLE task_gate_evidence ADD COLUMN required_artifact_types TEXT NOT NULL DEFAULT '[]'", []);
      await executor.run(dialect === "mysql"
        ? "CREATE TABLE agent_artifacts (id CHAR(36) PRIMARY KEY, run_id CHAR(36) NOT NULL, task_id CHAR(36) NOT NULL, project_id CHAR(36) NOT NULL, head_sha CHAR(64) NOT NULL, artifact_type VARCHAR(32) NOT NULL, name VARCHAR(180) NOT NULL, media_type VARCHAR(160) NOT NULL, file_size BIGINT NOT NULL, content_hash CHAR(64) NOT NULL, metadata_json JSON NOT NULL, content MEDIUMBLOB NOT NULL, created_by_id CHAR(36) NOT NULL, created_at VARCHAR(30) NOT NULL, UNIQUE KEY uq_agent_artifact_content (run_id, artifact_type, head_sha, content_hash), INDEX idx_agent_artifacts_task_head (task_id, head_sha, artifact_type), INDEX idx_agent_artifacts_run (run_id, created_at), FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE, FOREIGN KEY (created_by_id) REFERENCES users(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        : "CREATE TABLE agent_artifacts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, head_sha TEXT NOT NULL, artifact_type TEXT NOT NULL CHECK (artifact_type IN ('CHANGED_FILES','COMMIT','TEST_RESULT','COVERAGE','SCREENSHOT','TOOL_OUTCOME','PROMPT','MODEL','EXECUTION_ENVIRONMENT')), name TEXT NOT NULL, media_type TEXT NOT NULL, file_size INTEGER NOT NULL, content_hash TEXT NOT NULL, metadata_json TEXT NOT NULL, content BLOB NOT NULL, created_by_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, UNIQUE (run_id, artifact_type, head_sha, content_hash))", []);
      if (dialect === "sqlite") {
        await executor.run("CREATE INDEX idx_agent_artifacts_task_head ON agent_artifacts(task_id, head_sha, artifact_type)", []);
        await executor.run("CREATE INDEX idx_agent_artifacts_run ON agent_artifacts(run_id, created_at)", []);
      }
    },
  },
  {
    version: "0033_project_archived_at",
    async up(executor, dialect) {
      // Nullable and additive: existing projects stay active and older readers ignore the column.
      // MySQL auto-commits ALTER before the ledger insert, so a retry must tolerate an existing column.
      if (await hasColumn(executor, dialect, "projects", "archived_at")) return;
      await executor.run(dialect === "mysql" ? "ALTER TABLE projects ADD COLUMN archived_at VARCHAR(30) NULL" : "ALTER TABLE projects ADD COLUMN archived_at TEXT NULL", []);
    },
  },
  {
    version: "0034_fix_escalation",
    async up(executor, dialect) {
      // All nullable: escalation is off until a project opts in, and existing runs have no recorded decision.
      // MySQL auto-commits each ALTER, so a retry must tolerate columns that already exist.
      const columns = [
        ["projects", "escalation_policy", "TEXT"],
        ["agent_runs", "requested_model", "VARCHAR(120)"],
        ["agent_runs", "model", "VARCHAR(120)"],
        ["agent_runs", "escalation_status", "VARCHAR(16)"],
        ["agent_runs", "escalation_reason", "TEXT"],
      ] as const;
      for (const [table, column, mysqlType] of columns) {
        if (await hasColumn(executor, dialect, table, column)) continue;
        await executor.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${dialect === "mysql" ? mysqlType : "TEXT"} NULL`, []);
      }
    },
  },
  {
    version: "0035_integration_identities",
    before: async (adapter, dialect) => {
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = OFF", []);
    },
    async up(executor, dialect) {
      await allowIntegrationUsers(executor, dialect);
    },
    after: async (adapter, dialect) => {
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = ON", []);
    },
  },
  {
    version: "0036_agent_usage_reported",
    async up(executor, dialect) {
      // Earlier releases stored 0 when a provider reported nothing, so only a non-zero value proves a report.
      const flags = [["tokens_reported", "input_tokens + output_tokens"], ["cost_reported", "cost_micros"], ["tool_calls_reported", "tool_calls"]] as const;
      for (const [column, value] of flags) {
        if (!(await hasColumn(executor, dialect, "agent_usage_events", column))) await executor.run(`ALTER TABLE agent_usage_events ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`, []);
        await executor.run(`UPDATE agent_usage_events SET ${column} = 1 WHERE ${value} > 0`, []);
      }
    },
  },
  {
    version: "0037_alerts",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      const table = mysql ? ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci" : ")";
      const id = mysql ? "CHAR(36)" : "TEXT";
      const at = mysql ? "VARCHAR(30)" : "TEXT";
      const string = (length: number) => mysql ? `VARCHAR(${length})` : "TEXT";
      await executor.run(`CREATE TABLE IF NOT EXISTS alert_channels (channel ${string(24)} PRIMARY KEY, credential_ciphertext TEXT NOT NULL, account_id ${string(64)} NOT NULL, account_name ${string(120)} NOT NULL, public_url ${string(500)} NOT NULL, updated_at ${at} NOT NULL${table}`, []);
      await executor.run(`CREATE TABLE IF NOT EXISTS alert_subscriptions (user_id ${id} NOT NULL, channel ${string(24)} NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, destination ${string(120)} NULL, destination_label ${string(120)} NULL, link_code_hash ${string(64)} NULL, link_expires_at ${at} NULL, updated_at ${at} NOT NULL, PRIMARY KEY (user_id, channel), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE${table}`, []);
      // open_key names the person, channel and inbox item while the item is waiting, so the unique
      // index allows one alert per item. It is cleared when the item leaves that person's inbox.
      await executor.run(`CREATE TABLE IF NOT EXISTS alert_deliveries (id ${id} PRIMARY KEY, user_id ${id} NOT NULL, channel ${string(24)} NOT NULL, item_id ${string(180)} NOT NULL, item_type ${string(24)} NOT NULL, task_id ${id} NOT NULL, open_key ${string(250)} NULL UNIQUE, status ${string(16)} NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at ${at} NOT NULL, locked_until ${at} NULL, last_error ${string(250)} NULL, delivered_at ${at} NULL, created_at ${at} NOT NULL, updated_at ${at} NOT NULL, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE${table}`, []);
      if (!(await hasIndex(executor, dialect, "alert_deliveries", "idx_alert_deliveries_user"))) await executor.run("CREATE INDEX idx_alert_deliveries_user ON alert_deliveries (user_id, channel, created_at)", []);
      if (!(await hasIndex(executor, dialect, "alert_deliveries", "idx_alert_deliveries_created"))) await executor.run("CREATE INDEX idx_alert_deliveries_created ON alert_deliveries (created_at, id)", []);
    },
  },
  {
    version: "0038_people_accounts",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      const id = mysql ? "CHAR(36)" : "TEXT";
      const at = mysql ? "VARCHAR(30)" : "TEXT";
      const string = (length: number) => mysql ? `VARCHAR(${length})` : "TEXT";
      // Sign-in tokens carry this number, so raising it ends every earlier session.
      if (!(await hasColumn(executor, dialect, "users", "session_version"))) await executor.run("ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0", []);
      if (!(await hasColumn(executor, dialect, "users", "deactivated_at"))) await executor.run(`ALTER TABLE users ADD COLUMN deactivated_at ${at} NULL`, []);
      await executor.run(`CREATE TABLE IF NOT EXISTS account_links (id ${id} PRIMARY KEY, kind ${string(16)} NOT NULL CHECK (kind IN ('INVITE', 'RESET')), token_hash ${string(64)} NOT NULL UNIQUE, email ${string(320)} NOT NULL, user_id ${id} NULL, role ${string(16)} NULL, created_by_id ${id} NOT NULL, expires_at ${at} NOT NULL, used_at ${at} NULL, revoked_at ${at} NULL, created_at ${at} NOT NULL, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY (created_by_id) REFERENCES users(id) ON DELETE CASCADE${mysql ? ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci" : ")"}`, []);
    },
  },
  {
    version: "0039_agent_run_kinds",
    before: async (adapter, dialect) => {
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = OFF", []);
    },
    async up(executor, dialect) {
      await allowAllAgentRunKinds(executor, dialect);
    },
    after: async (adapter, dialect) => {
      if (dialect === "sqlite") await adapter.run("PRAGMA foreign_keys = ON", []);
    },
  },
  {
    version: "0040_project_management",
    async up(executor, dialect) {
      // Null keeps management off for every existing project. MySQL auto-commits the ALTER, so a retry must tolerate the column.
      if (!(await hasColumn(executor, dialect, "projects", "management_policy"))) await executor.run("ALTER TABLE projects ADD COLUMN management_policy TEXT NULL", []);
    },
  },
  {
    version: "0041_task_management",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      const id = mysql ? "CHAR(36)" : "TEXT";
      const date = mysql ? "VARCHAR(30)" : "TEXT";
      if (!(await hasColumn(executor, dialect, "projects", "management_seen_at"))) await executor.run(`ALTER TABLE projects ADD COLUMN management_seen_at ${date} NULL`, []);
      // The latest hand-over per task. It counts only while the task keeps this status and assignee.
      await executor.run(`CREATE TABLE IF NOT EXISTS task_management (task_id ${id} NOT NULL PRIMARY KEY, status ${mysql ? "VARCHAR(32)" : "TEXT"} NOT NULL, role ${mysql ? "VARCHAR(16)" : "TEXT"} NOT NULL, agent_id ${id} NOT NULL, dispatched_at ${date} NOT NULL, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE, FOREIGN KEY (agent_id) REFERENCES users(id) ON DELETE CASCADE)${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci" : ""}`, []);
    },
  },
  {
    version: "0042_task_holds",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      const id = mysql ? "CHAR(36)" : "TEXT";
      const date = mysql ? "VARCHAR(30)" : "TEXT";
      // A released hold stays until the task is handed over or moves on, so the manager knows to resume it.
      await executor.run(`CREATE TABLE IF NOT EXISTS task_holds (task_id ${id} NOT NULL PRIMARY KEY, id ${id} NOT NULL, reason TEXT NOT NULL, held_at ${date} NOT NULL, released_at ${date} NULL, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE)${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci" : ""}`, []);
    },
  },
  {
    version: "0043_run_limit_requests",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      // MySQL auto-commits each ALTER, so a retry must tolerate columns that already exist. Every existing grant allowed one run.
      const columns = [
        ["agent_cycle_grants", "additional_runs", "INTEGER NOT NULL DEFAULT 1"],
        ["task_holds", "kind", `${mysql ? "VARCHAR(16)" : "TEXT"} NOT NULL DEFAULT 'STUCK'`],
        ["task_holds", "request", "TEXT NULL"],
        ["task_holds", "stopped_at", `${mysql ? "VARCHAR(30)" : "TEXT"} NULL`],
      ] as const;
      for (const [table, column, type] of columns) if (!(await hasColumn(executor, dialect, table, column))) await executor.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`, []);
    },
  },
  {
    version: "0044_phase_alerts",
    async up(executor, dialect) {
      // Raised whenever unfinished work enters the phase, which tells one completion from the next.
      if (!(await hasColumn(executor, dialect, "phases", "work_version"))) await executor.run("ALTER TABLE phases ADD COLUMN work_version INTEGER NOT NULL DEFAULT 0", []);
      // An alert is about a task or a phase, so task_id becomes optional. MySQL auto-commits, so a retry must tolerate either change.
      if (dialect === "mysql") {
        await executor.run("ALTER TABLE alert_deliveries MODIFY COLUMN task_id CHAR(36) NULL", []);
        if (!(await hasColumn(executor, dialect, "alert_deliveries", "phase_id"))) await executor.run("ALTER TABLE alert_deliveries ADD COLUMN phase_id CHAR(36) NULL, ADD CONSTRAINT fk_alert_deliveries_phase FOREIGN KEY (phase_id) REFERENCES phases(id) ON DELETE CASCADE", []);
        return;
      }
      // SQLite cannot drop NOT NULL, so the table is rebuilt. Nothing references it.
      const columns = "id, user_id, channel, item_id, item_type, task_id, open_key, status, attempt_count, next_attempt_at, locked_until, last_error, delivered_at, created_at, updated_at";
      await executor.run("CREATE TABLE alert_deliveries_next (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, channel TEXT NOT NULL, item_id TEXT NOT NULL, item_type TEXT NOT NULL, task_id TEXT NULL REFERENCES tasks(id) ON DELETE CASCADE, phase_id TEXT NULL REFERENCES phases(id) ON DELETE CASCADE, open_key TEXT NULL UNIQUE, status TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, locked_until TEXT NULL, last_error TEXT NULL, delivered_at TEXT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)", []);
      await executor.run(`INSERT INTO alert_deliveries_next (${columns}) SELECT ${columns} FROM alert_deliveries`, []);
      await executor.run("DROP TABLE alert_deliveries", []);
      await executor.run("ALTER TABLE alert_deliveries_next RENAME TO alert_deliveries", []);
      await executor.run("CREATE INDEX idx_alert_deliveries_user ON alert_deliveries (user_id, channel, created_at)", []);
      await executor.run("CREATE INDEX idx_alert_deliveries_created ON alert_deliveries (created_at, id)", []);
    },
  },
  {
    version: "0045_alert_replies",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      const string = (length: number) => mysql ? `VARCHAR(${length})` : "TEXT";
      // Identifies the sent message, so a reply to it can be matched to what it was about.
      if (!(await hasColumn(executor, dialect, "alert_deliveries", "message_key"))) await executor.run(`ALTER TABLE alert_deliveries ADD COLUMN message_key ${string(64)} NULL`, []);
      if (!(await hasIndex(executor, dialect, "alert_deliveries", "idx_alert_deliveries_message"))) await executor.run("CREATE INDEX idx_alert_deliveries_message ON alert_deliveries (message_key)", []);
      // One server at a time reads each channel's messages.
      await executor.run(`CREATE TABLE IF NOT EXISTS alert_readers (channel ${string(24)} NOT NULL PRIMARY KEY, holder ${string(36)} NOT NULL, expires_at ${string(30)} NOT NULL, last_error ${string(250)} NULL${mysql ? ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci" : ")"}`, []);
    },
  },
  {
    version: "0046_scheduled_backups",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      const table = mysql ? ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci" : ")";
      const id = mysql ? "CHAR(36)" : "TEXT";
      const at = mysql ? "VARCHAR(30)" : "TEXT";
      const string = (length: number) => mysql ? `VARCHAR(${length})` : "TEXT";
      // One row shared by every API server. locked_by names the server that is making a backup.
      await executor.run(`CREATE TABLE IF NOT EXISTS backup_schedule (id ${string(16)} PRIMARY KEY, next_run_at ${at} NOT NULL, locked_by ${id} NULL, locked_until ${at} NULL, last_success_at ${at} NULL, last_file_name ${string(120)} NULL, last_file_size BIGINT NULL, last_error ${string(250)} NULL, last_failed_at ${at} NULL, failing_since ${at} NULL${table}`, []);
      // Only files listed here are ever deleted.
      await executor.run(`CREATE TABLE IF NOT EXISTS scheduled_backup_files (file_name ${string(120)} PRIMARY KEY, folder TEXT NOT NULL, created_at ${at} NOT NULL${table}`, []);
    },
  },
  {
    version: "0047_pending_backup",
    async up(executor, dialect) {
      if (!(await hasColumn(executor, dialect, "backup_schedule", "pending_file_name"))) {
        await executor.run("ALTER TABLE backup_schedule ADD COLUMN pending_file_name VARCHAR(120) NULL", []);
      }
    },
  },
  {
    version: "0048_gate_merge_delivery",
    async up(executor, dialect) {
      if (!(await hasColumn(executor, dialect, "task_gate_evidence", "delivery_json"))) await executor.run("ALTER TABLE task_gate_evidence ADD COLUMN delivery_json TEXT NULL", []);
    },
  },
  {
    version: "0049_automatic_recovery",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      const at = mysql ? "VARCHAR(30)" : "TEXT";
      // MySQL auto-commits each ALTER, so a retry must tolerate columns that already exist.
      const columns = [
        ["users", "cooldown_until", `${at} NULL`],
        ["users", "cooldown_reason", "TEXT NULL"],
        ["agent_runs", "retry_at", `${at} NULL`],
        ["agent_runs", "retry_reason", "TEXT NULL"],
        ["agent_runs", "retry_count", "INTEGER NOT NULL DEFAULT 0"],
        ["agent_runs", "moved_from_agent_id", `${mysql ? "CHAR(36)" : "TEXT"} NULL`],
        ["agent_runs", "repair_kind", `${mysql ? "VARCHAR(16)" : "TEXT"} NULL`],
        ["agent_runs", "repair_reason", "TEXT NULL"],
        ["task_gate_evidence", "repair_json", "TEXT NULL"],
      ] as const;
      for (const [table, column, type] of columns) if (!(await hasColumn(executor, dialect, table, column))) await executor.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`, []);
      if (!(await hasIndex(executor, dialect, "agent_runs", "idx_agent_runs_retry"))) await executor.run("CREATE INDEX idx_agent_runs_retry ON agent_runs (retry_at)", []);
    },
  },
  {
    version: "0050_planning_runs",
    async before(db, dialect) {
      if (dialect === "sqlite") await db.run("PRAGMA foreign_keys = OFF", []);
    },
    async after(db, dialect) {
      if (dialect === "sqlite") await db.run("PRAGMA foreign_keys = ON", []);
    },
    async up(db, dialect) {
      const check = "CHECK (kind IN ('IMPLEMENTATION', 'REVIEW', 'RE_REVIEW', 'FIX', 'PLAN'))";
      if (dialect === "mysql") {
        const checks = await db.all<{ name: string; check_clause: string }>(
          "SELECT t.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS check_clause FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c USING (CONSTRAINT_SCHEMA, CONSTRAINT_NAME) WHERE t.CONSTRAINT_SCHEMA = DATABASE() AND t.TABLE_NAME = 'agent_runs' AND t.CONSTRAINT_TYPE = 'CHECK'", []);
        const old = checks.find(row => /\bkind\b/i.test(row.check_clause));
        if (old?.check_clause.includes("PLAN")) return;
        if (!old || !/^[\w$]+$/.test(old.name)) throw new Error("Missing or invalid agent run kind constraint");
        await db.run("ALTER TABLE agent_runs DROP CHECK `" + old.name + "`, ADD CONSTRAINT chk_agent_run_kind " + check, []);
        return;
      }
      const table = await db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'agent_runs' AND type = 'table'", []);
      const old = table?.sql.match(/CHECK\s*\(\s*kind\s+IN\s*\([^)]*\)\s*\)/i)?.[0];
      if (!table || !old) throw new Error("Unexpected agent_runs definition");
      if (old.includes("'PLAN'")) return;
      const objects = await db.all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE tbl_name = 'agent_runs' AND type IN ('index','trigger') AND sql IS NOT NULL", []);
      await db.run(table.sql.replace(old, check).replace("agent_runs", "agent_runs_new"), []);
      await db.run("INSERT INTO agent_runs_new SELECT * FROM agent_runs", []);
      await db.run("DROP TABLE agent_runs", []);
      await db.run("ALTER TABLE agent_runs_new RENAME TO agent_runs", []);
      for (const object of objects) await db.run(object.sql, []);
      if (await db.get("PRAGMA foreign_key_check", [])) throw new Error("Planning migration broke foreign keys");
    },
  },
  {
    version: "0051_gate_diff_capacity",
    async up(db, dialect) {
      if (dialect === "mysql") await db.run("ALTER TABLE task_gate_evidence MODIFY delivery_json MEDIUMTEXT NULL", []);
    },
  },
  {
    version: "0052_merge_leases",
    async up(db) {
      await db.run("CREATE TABLE IF NOT EXISTS merge_leases (target_key CHAR(64) PRIMARY KEY, holder CHAR(36) NOT NULL, expires_at VARCHAR(32) NOT NULL)", []);
    },
  },
  {
    version: "0053_expected_files",
    async up(db, dialect) {
      for (const table of ["tasks", "agent_plans"]) {
        if (!(await hasColumn(db, dialect, table, "expected_files"))) await db.run(`ALTER TABLE ${table} ADD COLUMN expected_files TEXT NULL`, []);
      }
    },
  },
  {
    version: "0054_acceptance_criteria",
    async up(executor, dialect) {
      for (const table of ["tasks", "agent_plans"]) {
        if (!(await hasColumn(executor, dialect, table, "criteria_json"))) {
          await executor.run(`ALTER TABLE ${table} ADD COLUMN criteria_json ${dialect === "mysql" ? "MEDIUMTEXT" : "TEXT"} NULL`, []);
        }
      }
    },
  },
  {
    version: "0055_gate_head_recorded_at",
    async up(executor, dialect) {
      if (!(await hasColumn(executor, dialect, "task_gate_evidence", "head_recorded_at"))) {
        await executor.run("ALTER TABLE task_gate_evidence ADD COLUMN head_recorded_at VARCHAR(30) NULL", []);
      }
      await executor.run("UPDATE task_gate_evidence SET head_recorded_at = updated_at WHERE head_recorded_at IS NULL", []);
    },
  },
  {
    version: "0056_issue_imports",
    async up(db, dialect) {
      // Keep the key after a task is deleted so polling cannot recreate it.
      await db.run(`CREATE TABLE IF NOT EXISTS issue_imports (
        project_id CHAR(36) NOT NULL, source_url VARCHAR(400) NOT NULL,
        task_id CHAR(36) NULL UNIQUE, comment_id VARCHAR(32) NULL,
        PRIMARY KEY (project_id, source_url),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
      )${dialect === "mysql" ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci" : ""}`, []);
    },
  },
  {
    version: "0057_project_lessons",
    async up(executor, dialect) {
      const mysql = dialect === "mysql";
      const id = mysql ? "CHAR(36)" : "TEXT";
      const suffix = mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci" : "";
      await executor.run(`CREATE TABLE IF NOT EXISTS project_lessons (
        project_id ${id} NOT NULL, cause CHAR(64) NOT NULL, decision TEXT NOT NULL,
        decided_by ${id} NOT NULL, decided_at VARCHAR(30) NOT NULL,
        PRIMARY KEY(project_id, cause), FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      )${suffix}`, []);
      await executor.run(`CREATE TABLE IF NOT EXISTS lesson_failures (
        task_id ${id} NOT NULL, cause CHAR(64) NOT NULL, summary TEXT NOT NULL, observed_at VARCHAR(30) NOT NULL,
        PRIMARY KEY(task_id, cause), FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      )${suffix}`, []);
    },
  },
];

async function validateMigrationLedger(adapter: Adapter, registry: readonly Migration[]) {
  const rows = await adapter.all<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version", []);
  const known = new Set([...registry.map((migration) => migration.version), ...LEGACY_MIGRATION_VERSIONS]);
  const unknown = rows.map((row) => row.version).filter((version) => !known.has(version));
  if (unknown.length > 0) throw new Error(`Database has unknown migration version(s): ${unknown.join(", ")}. Start TaskForge with a matching or newer release; do not edit the migration ledger manually.`);

  const applied = new Set(rows.map((row) => row.version));
  let missing: string | undefined;
  for (const migration of registry) {
    if (!applied.has(migration.version)) missing ??= migration.version;
    else if (missing) throw new Error(`Database migration history is inconsistent: ${migration.version} is applied after missing ${missing}. Restore the ledger from backup or deploy the release that created it.`);
  }
  return applied;
}

export async function runMigrations(adapter: Adapter, dialect: DatabaseDriver, registry: readonly Migration[] = migrations) {
  await adapter.withMigrationLock(async () => {
    await adapter.run("CREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(120) PRIMARY KEY, applied_at VARCHAR(30) NOT NULL)", []);
    const applied = await validateMigrationLedger(adapter, registry);
    for (const migration of registry) {
      if (applied.has(migration.version)) continue;
      try {
        await migration.before?.(adapter, dialect);
        const apply = async (executor: Executor) => {
          if (await executor.get("SELECT 1 FROM schema_migrations WHERE version = ?", [migration.version])) return;
          await migration.up(executor, dialect);
          await executor.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [migration.version, new Date().toISOString()]);
        };
        if (dialect === "sqlite") await adapter.transaction(apply, { immediate: true });
        else await apply(adapter);
        applied.add(migration.version);
      } finally {
        await migration.after?.(adapter, dialect);
      }
    }
  });
}

export const db = new Database();
