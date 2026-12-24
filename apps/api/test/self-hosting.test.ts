import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { useIsolatedDatabase } from "./support/isolated-database.js";

const testDir = mkdtempSync(path.join(tmpdir(), "taskforge-self-hosting-"));
const dropDatabase = await useIsolatedDatabase(testDir);
const webRoot = path.join(testDir, "web");
mkdirSync(path.join(webRoot, "assets"), { recursive: true });
writeFileSync(path.join(webRoot, "index.html"), "<title>TaskForge</title>");
writeFileSync(path.join(webRoot, "assets", "app-abc123.js"), "export {};");
const jwtSecretFile = path.join(testDir, "secrets", "jwt-secret");
const tokenKeyFile = path.join(testDir, "secrets", "token-encryption-key");
const passwordFile = path.join(testDir, "initial-admin-password");
delete process.env.JWT_SECRET;
delete process.env.TOKEN_ENCRYPTION_KEY;
Object.assign(process.env, { JWT_SECRET_FILE: jwtSecretFile, TOKEN_ENCRYPTION_KEY_FILE: tokenKeyFile, WEB_ROOT: webRoot, TEST: "1" });

const { ensureSecretFile } = await import("../src/lib/secret-file.js");
ensureSecretFile(jwtSecretFile);
ensureSecretFile(tokenKeyFile);
const { config } = await import("../src/config.js");
const { db } = await import("../src/db/database.js");
const { ensureFirstAdministrator } = await import("../src/db/administrators.js");
const { buildApp } = await import("../src/app.js");
const app = await buildApp();

after(async () => {
  await app.close();
  await db.close();
  await dropDatabase();
  rmSync(testDir, { recursive: true, force: true });
});

const login = (email: string, password: string) => app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });

test("generated secrets are private, distinct, used by the API, and kept on the next start", () => {
  const secret = readFileSync(jwtSecretFile, "utf8");
  assert.ok(secret.length >= 32);
  assert.equal(statSync(jwtSecretFile).mode & 0o777, 0o600);
  assert.notEqual(secret, readFileSync(tokenKeyFile, "utf8"));
  assert.equal(config.jwtSecret, secret);
  assert.equal(config.tokenEncryptionKey, readFileSync(tokenKeyFile, "utf8"));
  ensureSecretFile(jwtSecretFile);
  assert.equal(readFileSync(jwtSecretFile, "utf8"), secret);
});

test("an empty secret file stops startup instead of weakening the secret", () => {
  const empty = path.join(testDir, "empty-secret");
  writeFileSync(empty, "");
  assert.throws(() => ensureSecretFile(empty), /empty/);
});

test("the first administrator is created once and can sign in", async () => {
  const options = { email: "owner@example.com", passwordFile };
  assert.equal(await ensureFirstAdministrator(options), true);
  assert.equal(statSync(passwordFile).mode & 0o777, 0o600);
  const password = readFileSync(passwordFile, "utf8").trim();
  const response = await login(options.email, password);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().user.role, "ADMIN");

  rmSync(passwordFile);
  assert.equal(await ensureFirstAdministrator(options), false);
  assert.equal(existsSync(passwordFile), false);
  assert.equal((await login(options.email, password)).statusCode, 200);
});

test("the API serves the web app beside its own routes", async () => {
  const page = await app.inject({ method: "GET", url: "/?project=TAS&task=TAS-1" });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers["content-type"]), /text\/html/);
  assert.equal(page.headers["cache-control"], "no-cache");
  const asset = await app.inject({ method: "GET", url: "/assets/app-abc123.js" });
  assert.match(String(asset.headers["cache-control"]), /immutable/);
  assert.equal((await app.inject({ method: "GET", url: "/health" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/projects" })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/missing" })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: "/../secrets/jwt-secret" })).statusCode, 404);
});
