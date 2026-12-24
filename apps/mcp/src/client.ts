import type { Config } from "./config.js";

const REQUEST_TIMEOUT_MS = 30_000;
type Issue = { path?: Array<string | number>; message?: string };

/** Calls the TaskForge API with the agent's own token, so the API decides what is allowed. */
export class TaskForgeClient {
  constructor(private readonly config: Config, private readonly fetchImpl: typeof fetch = fetch) {}

  /** Removes the configured token, and anything else shaped like a TaskForge token. */
  redact(text: string) {
    return text.replaceAll(this.config.token, "[REDACTED]").replace(/\btfr?_[A-Za-z0-9_-]{12,}/g, "[REDACTED]");
  }

  async request<T>(method: "GET" | "POST" | "PATCH", path: string, body?: object): Promise<T> {
    let status: number;
    let text: string;
    try {
      const response = await this.fetchImpl(`${this.config.url}/api${path}`, {
        method,
        headers: { authorization: `Bearer ${this.config.token}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // Following a redirect can turn a write into a GET, which would look like success.
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      text = await response.text();
    } catch {
      const retry = method === "GET" ? "" : " The change may still have been saved, so read the task before retrying.";
      throw new Error(`Could not reach TaskForge at ${this.config.url}. Check TASKFORGE_URL and that TaskForge is running.${retry}`);
    }
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = undefined; }
    if (status >= 400) throw new Error(refusal(status, data));
    if (typeof data !== "object" || data === null) throw new Error(`TaskForge did not return JSON (${status}). Check that TASKFORGE_URL points to TaskForge.`);
    return data as T;
  }
}

function refusal(status: number, data: unknown) {
  const { error, issues } = (typeof data === "object" && data !== null ? data : {}) as { error?: unknown; issues?: unknown };
  const details = Array.isArray(issues) ? (issues as Issue[]).map((issue) => `${issue.path?.join(".") || "request"}: ${issue.message ?? "invalid"}`).join("; ") : "";
  const hint = status === 401 ? " Check TASKFORGE_TOKEN: it may be expired or revoked." : "";
  return `TaskForge refused the request (${status}): ${typeof error === "string" ? error : "no reason given"}${details ? ` - ${details}` : ""}${hint ? `.${hint}` : ""}`;
}
