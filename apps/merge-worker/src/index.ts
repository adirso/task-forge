import { setTimeout } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { installationToken } from "./credentials.js";
import { GithubClient } from "./github.js";
import { WorkPaused, needsSync, ordered, syncTask, type TaskforgeRequest } from "./worker.js";

const env = process.env;
for (const name of ["MERGE_WORKER_TASKFORGE_TOKEN", "TASKFORGE_API_URL", "TASKFORGE_PROJECT_ID"]) if (!env[name]) throw new Error(`${name} is required`);
const origin = new URL(env.TASKFORGE_API_URL!);
if (origin.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(origin.hostname)) throw new Error("TaskForge requires HTTPS");
const api: TaskforgeRequest = async (path, method = "GET", body) => {
  const response = await fetch(new URL(path, origin), { method, redirect: "error", signal: AbortSignal.timeout(30_000), headers: { accept: "application/json", authorization: `Bearer ${env.MERGE_WORKER_TASKFORGE_TOKEN}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (response.status === 409 && (await response.json()).error === "Agent work is paused") throw new WorkPaused();
  if (!response.ok) throw new Error(`TaskForge request failed (${response.status})`);
  return response.json();
};
const githubToken = env.MERGE_WORKER_GITHUB_TOKEN ?? (env.MERGE_WORKER_GITHUB_APP_ID && env.MERGE_WORKER_GITHUB_INSTALLATION_ID && env.MERGE_WORKER_GITHUB_PRIVATE_KEY_FILE ? installationToken({ appId: env.MERGE_WORKER_GITHUB_APP_ID, installationId: env.MERGE_WORKER_GITHUB_INSTALLATION_ID, privateKey: readFileSync(env.MERGE_WORKER_GITHUB_PRIVATE_KEY_FILE, "utf8") }) : null);
if (!githubToken) throw new Error("Configure dedicated Merge Worker GitHub App credentials or MERGE_WORKER_GITHUB_TOKEN");
const checkTimeout = Number(env.MERGE_WORKER_CHECK_TIMEOUT_MINUTES ?? 120);
if (!Number.isFinite(checkTimeout) || checkTimeout <= 0) throw new Error("Invalid check timeout");
if (!env.MERGE_WORKER_GITHUB_BOT_LOGIN?.endsWith("[bot]")) {
  console.warn("Merge Worker: set MERGE_WORKER_GITHUB_BOT_LOGIN to the dedicated App login including [bot]. Unverified branch updates require fresh approval.");
}
const github = new GithubClient(githubToken, fetch, env.MERGE_WORKER_ALLOW_BOT_REVIEWS, env.MERGE_WORKER_GITHUB_BOT_LOGIN);
const controller = new AbortController();
process.once("SIGINT", () => controller.abort()); process.once("SIGTERM", () => controller.abort());
const interval = Number(env.MERGE_WORKER_POLL_INTERVAL_MS ?? 30_000);
if (!Number.isFinite(interval) || interval < 5000) throw new Error("Poll interval must be at least 5000ms");
async function sweep() {
  const tasks: import("@taskforge/contracts").Task[] = [];
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
    const result = await api(`/api/projects/${encodeURIComponent(env.TASKFORGE_PROJECT_ID!)}/tasks?${query}`);
    tasks.push(...result.tasks);
    cursor = result.page?.hasMore ? result.page.nextCursor : null;
  } while (cursor);
  const sweep = new Map();
  for (const task of ordered(tasks)) {
    if (controller.signal.aborted) return;
    if (!needsSync(task) || !task.pullRequestUrl) continue;
    try {
      await syncTask({ id: task.id, pullRequestUrl: task.pullRequestUrl }, github, api, sweep, task.dependencies.some(d => d.isBlocking));
    } catch { process.stderr.write(`Merge Worker: synchronization failed for task ${task.id}\n`); }
  }
}
do {
  try { await sweep(); } catch { process.stderr.write("Merge Worker: sweep failed\n"); process.exitCode = 1; }
  if (process.argv.includes("--once") || controller.signal.aborted) break;
  await setTimeout(interval, undefined, { signal: controller.signal }).catch(() => undefined);
} while (!controller.signal.aborted);
