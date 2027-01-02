// A throwaway TaskForge for the README media. The app, One Above All, and the Merge Worker are real.
// The agents follow a script and GitHub is simulated, so no account or network access is needed.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GithubClient } from "../../apps/merge-worker/src/github.js";
import { syncTask } from "../../apps/merge-worker/src/worker.js";
import { TaskForgeApi } from "../../apps/one-above-all/src/api.js";
import { Manager } from "../../apps/one-above-all/src/worker.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TARGET = "b".repeat(40);
const CHECKS = ["Typecheck", "Tests", "Browser tests"];
export const sha = (text) => createHash("sha1").update(text).digest("hex");
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});
async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Starts the app on free ports with an empty temporary database. `stop` removes everything. */
export async function startApp() {
  const directory = await mkdtemp(path.join(tmpdir(), "taskforge-media-"));
  const webhooks = createServer((request, response) => { request.resume(); response.end("{}"); });
  const children = [];
  const stop = async () => {
    await Promise.all(children.map((child) => child.exitCode !== null || child.signalCode ? null : new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGTERM"); })));
    webhooks.closeAllConnections();
    webhooks.close();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    const [webhookPort, apiPort, webPort] = [await listen(webhooks), await freePort(), await freePort()];
    const env = {
      PATH: process.env.PATH, HOME: directory, NODE_ENV: "test", DATABASE_DRIVER: "sqlite", DATABASE_URL: "", BACKUP_DIR: "", TELEGRAM_BOT_TOKEN: "",
      DATABASE_PATH: path.join(directory, "taskforge.db"), ATTACHMENTS_PATH: path.join(directory, "attachments"),
      HOST: "127.0.0.1", PORT: String(apiPort), API_PORT: String(apiPort), WEB_HOST: "127.0.0.1", WEB_PORT: String(webPort),
      JWT_SECRET: "readme-media-only-secret-value", TOKEN_ENCRYPTION_KEY: "readme-media-only-secret-value",
      WEBHOOK_ALLOWED_ORIGINS: `http://127.0.0.1:${webhookPort}`, SENSITIVE_RATE_LIMIT: "10000",
    };
    const seed = spawnSync(process.execPath, ["--import", "tsx", "apps/api/src/db/seed.ts"], { cwd: root, env, encoding: "utf8" });
    if (seed.status !== 0) throw new Error(`Could not create the demo database:\n${seed.stderr}`);
    let output = "";
    const run = (args, cwd) => {
      const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output = (output + data).slice(-4000); });
      children.push(child);
    };
    run(["--import", "tsx", "apps/api/src/index.ts"], root);
    run([path.join(root, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"], path.join(root, "apps/web"));
    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const webUrl = `http://127.0.0.1:${webPort}`;
    for (const url of [`${apiUrl}/health`, webUrl]) {
      const deadline = Date.now() + 60_000;
      while (!(await fetch(url).then((response) => response.ok, () => false))) {
        if (Date.now() > deadline || children.some((child) => child.exitCode !== null)) throw new Error(`TaskForge did not start:\n${output}`);
        await wait(200);
      }
    }
    return { apiUrl, webUrl, webhookUrl: `http://127.0.0.1:${webhookPort}/agents/demo`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function createFactory(app) {
  let requests = 0;
  const call = async (token, method, route, body) => {
    const response = await fetch(`${app.apiUrl}/api${route}`, {
      method, body: body && JSON.stringify(body),
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }), "idempotency-key": `media-${++requests}` },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route} returned ${response.status}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const { token: owner } = await call(null, "POST", "/auth/login", { email: "demo@taskforge.local", password: "demo1234" });
  const asOwner = (method, route, body) => call(owner, method, route, body);
  for (const project of (await asOwner("GET", "/projects")).projects) await asOwner("DELETE", `/projects/${project.id}`);
  await asOwner("POST", "/notifications/read-all");

  const token = async (id, permissions) => (await asOwner("POST", `/users/${id}/tokens`, { name: "Demo", ...(permissions && { permissions }) })).token;
  const agent = async (name, { webhook = true, permissions } = {}) => {
    const { user } = await asOwner("POST", "/users/agents", { name });
    if (webhook) await asOwner("PATCH", `/users/${user.id}/webhook`, { webhookUrl: app.webhookUrl });
    return { id: user.id, name, token: await token(user.id, permissions) };
  };
  const existing = (await asOwner("GET", "/users")).users;
  const builder = { id: existing.find((user) => user.name === "Builder Agent").id, name: "Builder Agent" };
  await asOwner("PATCH", `/users/${builder.id}/webhook`, { webhookUrl: app.webhookUrl });
  builder.token = await token(builder.id);
  const reviewer = await agent("Reviewer Agent");
  reviewer.gateToken = await token(reviewer.id, ["task:gate:approve"]);
  const senior = await agent("Senior Agent");
  const boss = await agent("One Above All", { webhook: false, permissions: ["task:orchestrate"] });
  const merger = await agent("Merge Worker", { webhook: false, permissions: ["task:read", "task:gate:evidence", "task:gate:execute"] });
  const team = { builder, reviewer, senior, boss, merger, maya: existing.find((user) => user.name === "Maya Chen") };

  // The service waits a few seconds between runs. Moving its clock forward skips that wait.
  const managerApi = new TaskForgeApi(app.apiUrl, boss.token);
  const snapshot = managerApi.snapshot.bind(managerApi);
  managerApi.snapshot = async (id) => { const result = await snapshot(id); return { ...result, serverTime: new Date(Date.parse(result.serverTime) + 10_000).toISOString() }; };
  const problems = [];
  const manager = new Manager(managerApi, (message) => { if (/refused|returned|alerted/.test(message)) problems.push(message); });
  const dispatch = async () => { if (!(await manager.runCycle())) throw new Error(`One Above All could not run: ${problems.join("; ")}`); };

  const project = async ({ key, name, description, color, phases, tasksAtOnce = 2 }) => {
    const { project: created } = await asOwner("POST", "/projects", { key, name, description, color });
    for (const member of [builder, reviewer, senior, boss, merger, team.maya]) await asOwner("POST", `/projects/${created.id}/members`, { userId: member.id, role: "MEMBER" });
    await asOwner("PATCH", `/projects/${created.id}`, {
      availableStatuses: ["BACKLOG", "TODO", "IN_PROGRESS", "READY_FOR_REVIEW", "IN_REVIEW", "FIX_NEEDED", "FIX_IN_PROGRESS", "RE_REVIEW", "APPROVED", "PENDING_DECISION", "DONE"],
      defaultStatus: "BACKLOG",
      agentWorkflow: { implementationQueue: "TODO", implementationStart: "IN_PROGRESS", reviewHandoff: "READY_FOR_REVIEW", reviewStart: "IN_REVIEW", approved: "APPROVED", fixNeeded: "FIX_NEEDED", fixStart: "FIX_IN_PROGRESS", reReview: "RE_REVIEW" },
      reviewPolicy: { requireIndependentReview: true, requiredReviewerCount: 1, allowedReviewerAgentIds: [] },
      escalationPolicy: { agentId: senior.id, model: "strong", afterFixRequests: 1 },
      managementPolicy: { managerAgentId: boss.id, implementerAgentId: builder.id, reviewerAgentId: reviewer.id, maxActiveTasks: tasksAtOnce },
    });
    const list = (await asOwner("GET", `/projects/${created.id}/phases`)).phases;
    const ids = [];
    for (const [index, goal] of phases.entries()) {
      if (list[index]) await asOwner("PATCH", `/phases/${list[index].id}`, { goal });
      ids.push(list[index]?.id ?? (await asOwner("POST", `/projects/${created.id}/phases`, { goal })).phase.id);
    }
    return { id: created.id, key, phases: ids };
  };
  const task = async (target, title, input = {}) => (await asOwner("POST", `/projects/${target.id}/tasks`, { title, status: "BACKLOG", phaseId: target.phases[0], ...input })).task;
  const tasks = async (target) => (await asOwner("GET", `/projects/${target.id}/tasks`)).tasks;
  const find = async (target, title) => (await tasks(target)).find((item) => item.title === title);
  const runs = async (id) => (await asOwner("GET", `/tasks/${id}/runs`)).runs;

  // What a scripted agent does on its run.
  let events = 0;
  const start = async (worker, id, kind) => {
    const pending = (await runs(id)).find((run) => run.kind === kind && run.status === "PENDING") ?? (await call(worker.token, "POST", `/tasks/${id}/runs`, { kind })).run;
    const { run } = await call(worker.token, "POST", `/runs/${pending.id}/claim`, { leaseMs: 600_000 });
    const status = { IMPLEMENTATION: "IN_PROGRESS", REVIEW: "IN_REVIEW", FIX: "FIX_IN_PROGRESS" }[kind];
    if (status && !run.resumed && (await asOwner("GET", `/tasks/${id}`)).task.status !== status) await call(worker.token, "PATCH", `/tasks/${id}`, { status, runId: run.id });
    return { ...run, taskId: id, worker };
  };
  const log = (run, content) => call(run.worker.token, "POST", `/tasks/${run.taskId}/agent-logs`, { runId: run.id, provider: run.worker.name.split(" ")[0].toLowerCase(), stream: "stdout", category: "progress", sequence: ++events, eventId: `log-${events}`, content });
  const artifact = (run, headSha, type, name, mediaType, data, metadata) => call(run.worker.token, "POST", `/runs/${run.id}/artifacts`, { type, name, headSha, mediaType, data, metadata });
  const publish = async (run, { headSha, branch, pullRequest, title, files, captures }) => {
    await artifact(run, headSha, "CHANGED_FILES", "Changed files", "application/json", Buffer.from(JSON.stringify({ files })).toString("base64"), { files, added: [] });
    for (const { stage, name, data } of captures ?? []) await artifact(run, headSha, "SCREENSHOT", name, "image/png", data, { stage });
    await call(run.worker.token, "PUT", `/runs/${run.id}/handoff`, { branch, headSha, branchPublished: true, pullRequestUrl: `https://github.com/example/lumen/pull/${pullRequest}`, pullRequestTitle: title, pullRequestState: "OPEN", status: "PUBLISHED", controlVersion: run.controlVersion });
    await call(run.worker.token, "PATCH", `/tasks/${run.taskId}`, { status: run.kind === "FIX" ? "RE_REVIEW" : "READY_FOR_REVIEW", runId: run.id });
  };
  const finish = async (run, { inputTokens, outputTokens, costMicros, runtimeMs, model = "standard" } = {}) => {
    if (inputTokens) await call(run.worker.token, "POST", `/runs/${run.id}/usage`, { eventId: `usage-${++events}`, provider: run.worker.name.split(" ")[0].toLowerCase(), model, inputTokens, outputTokens, costMicros, runtimeMs });
    await call(run.worker.token, "POST", `/runs/${run.id}/complete`, { status: "SUCCEEDED", controlVersion: run.controlVersion });
  };
  const ask = (run, input) => call(run.worker.token, "POST", `/runs/${run.id}/interventions`, { action: "REQUEST_INPUT", controlVersion: run.controlVersion, input });
  const propose = async (id, plan) => {
    const { run: created } = await asOwner("POST", `/tasks/${id}/runs`, { kind: "PLAN", agentId: builder.id });
    const { run } = await call(builder.token, "POST", `/runs/${created.id}/claim`, { leaseMs: 600_000 });
    await call(builder.token, "POST", `/tasks/${id}/plans`, { sourceRunId: run.id, ...plan });
    await call(builder.token, "POST", `/runs/${run.id}/complete`, { status: "SUCCEEDED", controlVersion: run.controlVersion });
  };
  const requestFix = async (run, title, body) => {
    const { finding } = await call(run.worker.token, "POST", `/tasks/${run.taskId}/findings`, { severity: "P2", title, body, runId: run.id });
    await call(run.worker.token, "POST", `/findings/${finding.id}/disposition`, { disposition: "FIX_NEEDED", reason: body });
    return finding;
  };

  // The real Merge Worker against a GitHub where every check passes.
  const merged = new Set();
  const heads = new Map();
  const github = new GithubClient("simulated", async (input, init) => {
    const url = String(input);
    const number = Number(url.match(/\/pulls\/(\d+)/)?.[1]);
    if (url.endsWith("/graphql")) return Response.json({ data: { repository: { mergeQueue: null, ref: { target: { oid: TARGET } } }, node: { mergeQueueEntry: null } } });
    if (url.includes("/compare/")) return Response.json({ merge_base_commit: { sha: TARGET } });
    if (url.includes("/protection/")) return Response.json({ strict: true, contexts: CHECKS });
    if (url.includes("/check-runs")) return Response.json({ check_runs: CHECKS.map((name) => ({ name, head_sha: url.match(/commits\/(\w+)/)[1], status: "completed", conclusion: "success", app: { id: 1 } })) });
    if (/\/(rules|statuses|reviews)\b/.test(url)) return Response.json([]);
    if (init?.method === "PUT") { merged.add(number); return Response.json({ merged: true }); }
    return Response.json({ node_id: `PR_${number}`, head: { sha: heads.get(number) }, base: { ref: "main", sha: TARGET }, state: "open", merged: merged.has(number), draft: false });
  });
  const mergeWorker = async (id) => {
    const { task: current } = await asOwner("GET", `/tasks/${id}`);
    await syncTask(current, github, (route, method = "GET", body) => call(merger.token, method, route.replace(/^\/api/, ""), body));
  };
  /** CI reports, then the reviewer signs off the exact commit. */
  const approve = async (run, headSha, pullRequest) => {
    heads.set(pullRequest, headSha);
    await call(run.worker.token, "PATCH", `/tasks/${run.taskId}`, { status: "APPROVED", runId: run.id });
    await mergeWorker(run.taskId);
    await call(reviewer.gateToken, "POST", `/tasks/${run.taskId}/gate/approve`, { headSha });
  };

  return { owner, asOwner, call, team, dispatch, project, task, tasks, find, runs, start, log, publish, finish, ask, propose, requestFix, mergeWorker, approve };
}
