import type { ManagementSnapshot, Project, TaskManagementAction } from "@taskforge/contracts";

const REQUEST_TIMEOUT_MS = 15_000;

export function redact(value: string) {
  return value
    .replace(/(bearer\s+)[^\s"]+/gi, "$1[REDACTED]")
    .replace(/((?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s,;"]+/gi, "$1[REDACTED]")
    .replace(/tfr?_[A-Za-z0-9_-]+/g, "tf_[REDACTED]");
}

export class ApiError extends Error {
  /** `status` is null when TaskForge could not be reached. */
  constructor(readonly status: number | null, message: string) { super(message); this.name = "ApiError"; }
  /** TaskForge understood the request and said no, for example because the task changed. */
  get refused() { return this.status === 400 || this.status === 409; }
}

export type ManagedProject = Pick<Project, "id" | "key" | "managementPolicy">;
export interface ManagerApi {
  me(): Promise<string>;
  projects(): Promise<ManagedProject[]>;
  snapshot(projectId: string): Promise<ManagementSnapshot>;
  act(taskId: string, action: TaskManagementAction): Promise<void>;
}

export class TaskForgeApi implements ManagerApi {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async me() { return (await this.request<{ user: { id: string } }>("/api/auth/me")).user.id; }
  async projects() { return (await this.request<{ projects: ManagedProject[] }>("/api/projects")).projects; }
  async snapshot(projectId: string) { return (await this.request<{ management: ManagementSnapshot }>(`/api/projects/${projectId}/management`)).management; }
  async act(taskId: string, action: TaskManagementAction) { await this.request(`/api/tasks/${taskId}/management`, action); }

  /** Nothing is retried here: the next cycle reads the current state and decides again. */
  private async request<T>(path: string, body?: object): Promise<T> {
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: body ? "POST" : "GET",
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
