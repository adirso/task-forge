import type { GithubCredentials, MergeMethod } from "./github.js";

export interface MergeWorkerConfig { apiUrl: string; token: string; github: GithubCredentials; requiredChecks: string[]; method: MergeMethod; pollIntervalMs: number }

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MergeWorkerConfig {
  const value = (name: string) => env[name]?.trim() || null;
  const token = value("MERGE_WORKER_TOKEN");
  if (!token) throw new Error("MERGE_WORKER_TOKEN is required: create an agent token with the task:gate:evidence and task:merge permissions");
  const apiUrl = (value("TASKFORGE_API_URL") ?? "http://127.0.0.1:4000").replace(/\/+$/, "");
  const url = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("TASKFORGE_API_URL must be an http or https address without credentials, a query, or a fragment");

  const appId = value("MERGE_WORKER_GITHUB_APP_ID");
  const installationId = value("MERGE_WORKER_GITHUB_INSTALLATION_ID");
  const privateKey = value("MERGE_WORKER_GITHUB_PRIVATE_KEY")?.replace(/\\n/g, "\n") ?? null;
  const githubToken = value("MERGE_WORKER_GITHUB_TOKEN");
  const app = [appId, installationId, privateKey];
  if (app.some(Boolean) && !app.every(Boolean)) throw new Error("MERGE_WORKER_GITHUB_APP_ID, MERGE_WORKER_GITHUB_INSTALLATION_ID and MERGE_WORKER_GITHUB_PRIVATE_KEY must be set together");
  if (Boolean(appId) === Boolean(githubToken)) throw new Error("Set either the three MERGE_WORKER_GITHUB_ App variables or MERGE_WORKER_GITHUB_TOKEN");
  if (installationId && !/^\d+$/.test(installationId)) throw new Error("MERGE_WORKER_GITHUB_INSTALLATION_ID must be a number");

  const method = value("MERGE_WORKER_METHOD") ?? "merge";
  if (method !== "merge" && method !== "squash" && method !== "rebase") throw new Error("MERGE_WORKER_METHOD must be merge, squash or rebase");
  const pollIntervalMs = Number(value("MERGE_WORKER_POLL_INTERVAL_MS") ?? 60_000);
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 10_000 || pollIntervalMs > 600_000) throw new Error("MERGE_WORKER_POLL_INTERVAL_MS must be a whole number from 10000 to 600000");
  return {
    apiUrl, token, method, pollIntervalMs,
    github: githubToken ? { token: githubToken } : { appId: appId!, installationId: installationId!, privateKey: privateKey! },
    requiredChecks: [...new Set((value("MERGE_WORKER_REQUIRED_CHECKS") ?? "").split(",").map((name) => name.trim()).filter(Boolean))],
  };
}
