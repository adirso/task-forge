import { randomUUID } from "node:crypto";
import path from "node:path";
import mysql from "mysql2/promise";

/**
 * Point this test file at its own database and return its cleanup. Files run in parallel, and the
 * backup restore test in api.test.ts replaces every row of the shared MySQL database.
 */
export async function useIsolatedDatabase(directory: string): Promise<() => Promise<void>> {
  const shared = process.env.TEST_DATABASE_URL;
  if (!shared) {
    process.env.DATABASE_DRIVER = "sqlite";
    process.env.DATABASE_PATH = path.join(directory, "test.db");
    return async () => undefined;
  }
  const name = `taskforge_isolated_${randomUUID().replaceAll("-", "")}`;
  const query = async (sql: string) => {
    const connection = await mysql.createConnection(shared);
    try { await connection.query(sql); } finally { await connection.end(); }
  };
  await query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const url = new URL(shared);
  url.pathname = `/${name}`;
  process.env.DATABASE_DRIVER = "mysql";
  process.env.DATABASE_URL = url.toString();
  return () => query(`DROP DATABASE IF EXISTS \`${name}\``);
}
