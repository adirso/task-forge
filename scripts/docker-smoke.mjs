// Builds the image, starts it with Compose, and checks what the deployment guide promises.
// Usage: node scripts/docker-smoke.mjs [sqlite|mysql]. It uses its own Compose project and removes it afterwards.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const driver = process.argv[2] ?? "sqlite";
assert.ok(["sqlite", "mysql"].includes(driver), "Choose sqlite or mysql");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = process.env.SMOKE_PORT ?? "18080";
const url = `http://127.0.0.1:${port}`;
const env = { ...process.env, TASKFORGE_PORT: port, TASKFORGE_BIND: "127.0.0.1", TASKFORGE_MYSQL_PASSWORD: randomBytes(24).toString("hex"), TASKFORGE_BACKUP_DIR: "backups" };
const files = ["-f", "compose.yaml", ...(driver === "mysql" ? ["-f", "compose.mysql.yaml"] : [])];

const docker = (args, options = {}) => execFileSync("docker", args, { cwd: root, env, encoding: "utf8", timeout: 600_000, stdio: ["ignore", "pipe", "inherit"], ...options });
// An empty env file keeps the developer's own .env out of the check.
const composeArgs = (args) => ["compose", "--env-file", "/dev/null", "-p", `taskforge-smoke-${driver}`, ...files, ...args];
const compose = (...args) => docker(composeArgs(args));
const inContainer = (...args) => compose("exec", "-T", "taskforge", ...args).trim();
const up = (...args) => docker(composeArgs(["up", "-d", "--wait", "--wait-timeout", "180", ...args]), { stdio: "inherit" });
// A new connection each time: pooled ones would be dead after a container restart.
const request = (target, { method = "GET", headers, body } = {}) => new Promise((resolve, reject) => {
  http.request(target, { method, headers, agent: false }, async (response) => {
    try { resolve(new Response([204, 304].includes(response.statusCode) ? null : Buffer.concat(await response.toArray()), { status: response.statusCode })); } catch (error) { reject(error); }
  }).on("error", reject).end(body);
});
const step = (message) => console.log(`✓ ${message}`);

async function api(method, route, token, body) {
  const response = await request(`${url}/api${route}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.ok(response.ok, `${method} ${route} returned ${response.status}`);
  return response;
}
const signIn = async (password) => (await (await api("POST", "/auth/login", null, { email: "admin@taskforge.local", password })).json()).token;

async function assertWorkspace(token, taskId, attachment, content) {
  const { task } = await (await api("GET", `/tasks/${taskId}`, token)).json();
  assert.equal(task.title, "Survives upgrades");
  assert.equal(await (await request(`${url}${attachment.downloadUrl}`, { headers: { authorization: `Bearer ${token}` } })).text(), content);
}

try {
  compose("down", "-v", "--remove-orphans");
  up("--build");
  step("starts from a clean state and becomes healthy");

  assert.notEqual(inContainer("id", "-u"), "0");
  step("runs as a non-root user");

  const imageEnv = JSON.parse(docker(["image", "inspect", "taskforge", "--format", "{{json .Config.Env}}"]));
  assert.deepEqual(imageEnv.filter((entry) => /(SECRET|KEY|PASSWORD|TOKEN|DATABASE_URL)[A-Z_]*=/.test(entry) && !/^[A-Z_]+_FILE=\/data\//.test(entry)), []);
  const strayFiles = docker(["run", "--rm", "taskforge", "find", "/app", "/data", "-not", "-path", "*/node_modules/*", "-type", "f", "(", "-name", ".env*", "-o", "-name", "*.db", "-o", "-name", "*secret", "-o", "-path", "/data/*", ")"]);
  assert.equal(strayFiles.trim(), "");
  step("contains no secrets, env files or databases");

  const scheduled = () => inContainer("find", "/backups", "-type", "f", "-printf", "%m %f\n").split("\n").filter(Boolean);
  for (let attempt = 0; attempt < 30 && !scheduled().some((entry) => entry.endsWith(".tar.gz")); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1000));
  const firstBackup = scheduled();
  assert.equal(firstBackup.length, 1);
  assert.match(firstBackup[0], /^600 taskforge-scheduled-.*\.tar\.gz$/);
  step("makes a private scheduled backup");

  const page = await request(url);
  assert.equal(page.status, 200);
  const asset = (await page.text()).match(/\/assets\/[^"]+\.js/)?.[0];
  assert.ok(asset && (await request(`${url}${asset}`)).ok, "the web app script is missing");
  step("serves the web app");

  const password = inContainer("cat", "/data/initial-admin-password");
  assert.ok(password.length >= 20);
  assert.ok(!compose("logs", "--no-color", "taskforge").includes(password), "the first password reached the logs");
  const token = await signIn(password);
  step("signs in the first administrator");

  const { project } = await (await api("POST", "/projects", token, { name: "Smoke", key: "SMOKE", description: "Docker check" })).json();
  const { task } = await (await api("POST", `/projects/${project.id}/tasks`, token, { title: "Survives upgrades" })).json();
  const content = "attachment kept on the volume";
  const { attachment } = await (await api("POST", `/tasks/${task.id}/attachments`, token, { fileName: "note.txt", mimeType: "text/plain", data: Buffer.from(content).toString("base64") })).json();

  compose("restart", "taskforge");
  up();
  await assertWorkspace(token, task.id, attachment, content);
  step("keeps data and sessions after a restart");

  up("--force-recreate");
  await assertWorkspace(token, task.id, attachment, content);
  await signIn(password);
  assert.deepEqual(scheduled(), firstBackup);
  step("keeps data, sessions and the password, and makes no second backup, when the containers are replaced");

  // The commands from the deployment guide, ending on brand-new volumes as on another computer.
  const archive = "/data/backups/workspace.tar.gz";
  inContainer("node", "apps/api/dist/backup.js", "create", "--output", archive, "--include-secrets");
  const saved = docker(composeArgs(["exec", "-T", "taskforge", "tar", "-C", "/data", "-cf", "-", "secrets", "backups/workspace.tar.gz"]), { encoding: "buffer" });
  compose("down", "-v");
  docker(composeArgs(["run", "--rm", "-T", "taskforge", "tar", "-C", "/data", "-xf", "-"]), { input: saved, stdio: ["pipe", "pipe", "inherit"] });
  compose("run", "--rm", "-T", "taskforge", "node", "apps/api/dist/backup.js", "restore", "--input", archive, "--force");
  up();
  await assertWorkspace(token, task.id, attachment, content);
  step("restores a backup, with its secrets, onto new volumes");

  const changed = randomBytes(12).toString("hex");
  compose("exec", "-T", "-e", "ADMIN_EMAIL=admin@taskforge.local", "-e", `ADMIN_PASSWORD=${changed}`, "taskforge", "node", "apps/api/dist/db/bootstrap-admin.js");
  compose("restart", "taskforge");
  up();
  await signIn(changed);
  step("keeps a changed administrator password after a restart");
} catch (error) {
  try { console.error(compose("logs", "--no-color", "--tail", "100", "taskforge")); } catch { /* The containers never started. */ }
  throw error;
} finally {
  compose("down", "-v", "--remove-orphans");
}
