import { syncTask } from "./sync.js";
import type { MonitorWorkerOptions } from "./worker.js";
import { pullRequestStateSchema } from "@taskforge/contracts";

export async function taskforgeRequest(path: string, init: RequestInit = {}) {
  const response = await fetch(process.env.TASKFORGE_API_URL + path, {
    ...init, headers: { accept: "application/json", authorization: "Bearer " + process.env.TASKFORGE_TOKEN, ...init.headers },
  });
  if (!response.ok) {
    const category = response.status === 401 ? "AUTHENTICATION" : response.status === 403 ? "PERMISSION" : "UNKNOWN";
    const missing = (await response.text()).match(/\btask:(?:read|update:(?:branch|notes|status))\b/)?.[0];
    const hint = category === "AUTHENTICATION" ? "check TASKFORGE_TOKEN"
      : missing ? "missing " + missing : "requires task:read, task:update:branch, task:update:status and task:update:notes";
    const message = "TaskForge " + category + " (" + response.status + ") " + hint;
    console.error(message);
    throw Object.assign(new Error(message), { category });
  }
  return response.json() as Promise<any>;
}

export async function checkAccess() {
  if (!process.env.TASKFORGE_API_URL) return;
  if (!process.env.TASKFORGE_TOKEN) throw new Error("Missing TASKFORGE_TOKEN");
  const project = process.env.TASKFORGE_PROJECT_ID;
  await taskforgeRequest(project ? "/api/projects/" + project : "/api/projects");
}

export const applyResult: NonNullable<MonitorWorkerOptions["onResult"]> = async (item, result, checkpoint) => {
  if (!process.env.TASKFORGE_API_URL) return;
  const path = "/api/tasks/" + item.taskId;
  const headers = { "content-type": "application/json" };
  const outcome = await syncTask({
    id: item.taskId, runId: item.runId, status: item.status ?? "", approvalStatus: item.approvalStatus ?? "APPROVED",
    pullRequestUrl: item.pullRequestUrl, availableStatuses: item.availableStatuses ?? [],
  }, {
    lastState: checkpoint?.lastState, lastError: checkpoint?.lastError,
    fetchPullRequest: async () => ({ state: pullRequestStateSchema.parse(result.state), headSha: null, etag: result.etag ?? null }),
    updateTask: patch => taskforgeRequest(path, { method: "PATCH", headers, body: JSON.stringify(patch) }),
    recordActivity: async ({ state, errorCategory, runId }) => {
      const detail = errorCategory ? "Synchronization failed (" + errorCategory + ")" : "GitHub pull request observed as " + state;
      const body = "Delivery Monitor [run " + runId + "]: " + detail + ".";
      await taskforgeRequest(path + "/updates", { method: "POST", headers, body: JSON.stringify({ body }) })
        .catch(() => console.error("Delivery Monitor could not post activity"));
    },
  });
  if (outcome.errorCategory) throw Object.assign(new Error("Synchronization failed"), { category: outcome.errorCategory });
};
