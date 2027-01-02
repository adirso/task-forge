import { loadDeliveryMonitorConfig, monitorDatabaseConfig } from "./config.js";
import { SqliteMonitorStore, MysqlMonitorStore } from "./persistence.js";
import { runWorker, runSweep, type MonitorItem, type PollResult } from "./worker.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { applyResult, checkAccess, taskforgeRequest } from "./taskforge.js";
import type { MonitorCheckpoint } from "./persistence.js";
import { createGithubInstallationToken, fetchGithubPullRequest } from "./github.js";
export * from "./persistence.js";
export * from "./worker.js";
export * from "./github.js";
export * from "./sync.js";

const config = loadDeliveryMonitorConfig();
const database = monitorDatabaseConfig();
if (database.driver === "sqlite") mkdirSync(dirname(database.path || "./data/taskforge.db"), { recursive: true });
const store = database.driver === "mysql" ? new MysqlMonitorStore(database.url || "") : new SqliteMonitorStore(database.path || "./data/taskforge.db");
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());

function configuredItems(): MonitorItem[] {
  if (process.env.TASKFORGE_API_URL && process.env.TASKFORGE_PROJECT_ID) return [];
  if (!process.env.DELIVERY_MONITOR_ITEMS_JSON) return [];
  const parsed: unknown = JSON.parse(process.env.DELIVERY_MONITOR_ITEMS_JSON);
  if (!Array.isArray(parsed)) throw new Error("DELIVERY_MONITOR_ITEMS_JSON must be an array");
  return parsed as MonitorItem[];
}
async function listTaskforgeItems(limit: number): Promise<MonitorItem[]> {
  if (!process.env.TASKFORGE_API_URL || !process.env.TASKFORGE_PROJECT_ID) return configuredItems().slice(0, limit);
  const project = await taskforgeRequest(`/api/projects/${process.env.TASKFORGE_PROJECT_ID}`);
  const approvalStatus = project.project?.agentWorkflow?.approved ?? "APPROVED";
  const result = await taskforgeRequest(`/api/projects/${process.env.TASKFORGE_PROJECT_ID}/tasks?status=${approvalStatus}&limit=${limit}`);
  return (result.tasks ?? []).filter((task: any) => task.pullRequestUrl).map((task: any) => ({ runId: task.runId ?? task.id, taskId: task.id, pullRequestUrl: task.pullRequestUrl, status: task.status, approvalStatus, availableStatuses: project.project?.availableStatuses ?? [] }));
}
let githubToken: string | undefined = process.env.GITHUB_TOKEN;
async function pollGithub(item: MonitorItem, checkpoint: MonitorCheckpoint | null): Promise<PollResult> {
  if (!githubToken && config.githubAppId && config.githubInstallationId && config.githubPrivateKey) githubToken = await createGithubInstallationToken({ appId: config.githubAppId, installationId: config.githubInstallationId, privateKey: config.githubPrivateKey });
  const result = await fetchGithubPullRequest(item.pullRequestUrl, githubToken, fetch, checkpoint?.etag, checkpoint?.lastState);
  return { state: result.state, observedAt: new Date().toISOString(), etag: result.etag, cursor: null };
}
const options = { store, ownerId: process.env.DELIVERY_MONITOR_OWNER_ID ?? `monitor-${process.pid}`, config, list: async (_cursor: string | null, limit: number) => listTaskforgeItems(limit), poll: pollGithub, onResult: applyResult, onError: (category: string) => process.stderr.write(`Delivery Monitor error: ${category}\n`), onAudit: (event: string, item?: MonitorItem) => process.stdout.write(JSON.stringify({ event, taskId: item?.taskId, runId: item?.runId, observedAt: new Date().toISOString() }) + "\n") };

const once = process.argv.includes("--once");
if (config.enabled || once) {
  try {
    await checkAccess();
    if (once) {
      await store.migrate();
      await runSweep(options);
    } else {
      await runWorker(options, abort.signal);
    }
  } catch {
    console.error("Delivery Monitor failed. Check TaskForge access (TASKFORGE_API_URL, TASKFORGE_TOKEN, TASKFORGE_PROJECT_ID) and storage.");
    process.exitCode = 1;
  } finally {
    await store.close();
  }
}
