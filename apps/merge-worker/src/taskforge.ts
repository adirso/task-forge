import type { GateCheck, MergeFailureReason, MergeQueueItem, TaskGate } from "@taskforge/contracts";

const REQUEST_TIMEOUT_MS = 15_000;

export function redact(value: string) {
  return value
    .replace(/(bearer\s+)[^\s"]+/gi, "$1[REDACTED]")
    .replace(/((?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s,;"]+/gi, "$1[REDACTED]")
    .replace(/\b(?:gh[a-z]_|github_pat_|tfr?_)[A-Za-z0-9_-]+/g, "[REDACTED]");
}

export class ApiError extends Error {
  /** `status` is null when TaskForge could not be reached. */
  constructor(readonly status: number | null, message: string) { super(message); this.name = "ApiError"; }
  /** TaskForge understood the request and said no, for example because the task changed. */
  get refused() { return this.status === 400 || this.status === 409; }
}

export interface Evidence { headSha: string; pullRequestUrl: string; baseRef: string; requiredChecks: string[]; checks: GateCheck[] }
export type MergeOutcome =
  | { outcome: "MERGED"; headSha: string; pullRequestUrl: string; mergeCommitSha: string | null }
  | { outcome: "FAILED"; headSha: string; reason: MergeFailureReason; detail: string | null };

export interface TaskForge {
  queue(): Promise<MergeQueueItem[]>;
  record(taskId: string, evidence: Evidence): Promise<Pick<TaskGate, "mergedHeadSha" | "mergeStatus">>;
  start(taskId: string, headSha: string): Promise<void>;
  finish(taskId: string, result: MergeOutcome): Promise<void>;
}

export class TaskForgeApi implements TaskForge {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async queue() { return (await this.request<{ items: MergeQueueItem[] }>("GET", "/api/merge-queue")).items; }
  async record(taskId: string, evidence: Evidence) { return (await this.request<{ gate: TaskGate }>("PUT", `/api/tasks/${taskId}/gate`, evidence)).gate; }
  async start(taskId: string, headSha: string) { await this.request("POST", `/api/tasks/${taskId}/gate/merge/start`, { headSha }); }
  async finish(taskId: string, result: MergeOutcome) { await this.request("POST", `/api/tasks/${taskId}/gate/merge/result`, result); }

  /** Nothing is retried here: the next cycle reads the current state and decides again. */
  private async request<T>(method: string, path: string, body?: object): Promise<T> {
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { accept: "application/json", authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new ApiError(null, timedOut ? "TaskForge did not answer in time" : "Could not reach TaskForge");
    }
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!response.ok) {
      const message = (data as { error?: unknown } | null)?.error;
      throw new ApiError(response.status, redact(typeof message === "string" ? message : `TaskForge returned HTTP ${response.status}`).slice(0, 300));
    }
    if (typeof data !== "object" || data === null) throw new ApiError(response.status, "TaskForge did not return JSON");
    return data as T;
  }
}
