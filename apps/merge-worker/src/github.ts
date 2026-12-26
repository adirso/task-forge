import { createSign } from "node:crypto";
import type { DeliveryMonitorPullRequest, GateCheckStatus, MergeFailureReason } from "@taskforge/contracts";
import { redact } from "./taskforge.js";

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
/** GitHub works on a merge for a while before it answers. */
const MERGE_TIMEOUT_MS = 60_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export type GithubCredentials = { token: string } | { appId: string; installationId: string; privateKey: string };
export type MergeMethod = "merge" | "squash" | "rebase";
export type PullRequestRef = Pick<DeliveryMonitorPullRequest, "owner" | "repository" | "number">;
export interface PullRequest { state: "open" | "closed"; merged: boolean; draft: boolean; headSha: string; baseRef: string; mergeCommitSha: string | null }
export interface CheckResult { name: string; status: GateCheckStatus; detailsUrl: string | null }

export class GithubError extends Error {
  constructor(readonly reason: MergeFailureReason, message: string) { super(message); this.name = "GithubError"; }
  /** GitHub may have carried out the request even though no usable answer arrived. */
  get outcomeUnknown() { return this.reason === "NETWORK" || this.reason === "TIMEOUT"; }
}

export interface Github {
  pullRequest(ref: PullRequestRef): Promise<PullRequest>;
  requiredChecks(ref: PullRequestRef, baseRef: string): Promise<string[]>;
  checkResults(ref: PullRequestRef, headSha: string): Promise<CheckResult[]>;
  merge(ref: PullRequestRef, headSha: string, method: MergeMethod): Promise<void>;
}

const checkUrl = (value: unknown) => typeof value === "string" && URL.canParse(value) ? value : null;
const runStatus = (status: string, conclusion: string | null): GateCheckStatus => status !== "completed" ? "PENDING" : ["success", "neutral", "skipped"].includes(conclusion ?? "") ? "PASS" : "FAIL";
const contextStatus = (state: string): GateCheckStatus => state === "success" ? "PASS" : state === "pending" ? "PENDING" : "FAIL";

export class GithubApi implements Github {
  private installation: { token: string; expiresAt: number } | null = null;

  constructor(private readonly credentials: GithubCredentials, private readonly fetchImpl: typeof fetch = fetch, private readonly now = Date.now) {}

  async pullRequest(ref: PullRequestRef): Promise<PullRequest> {
    const body = await this.request<{ state: "open" | "closed"; merged: boolean; draft?: boolean; merge_commit_sha: string | null; head: { sha: string }; base: { ref: string } }>("GET", `${this.repo(ref)}/pulls/${ref.number}`);
    if (!body.head?.sha || !body.base?.ref || typeof body.merged !== "boolean") throw new GithubError("NETWORK", "GitHub returned an incomplete pull request");
    // Before the merge, merge_commit_sha is only a test merge.
    return { state: body.state, merged: body.merged, draft: body.draft === true, headSha: body.head.sha, baseRef: body.base.ref, mergeCommitSha: body.merged ? body.merge_commit_sha : null };
  }

  /** Required by classic branch protection or by a ruleset. */
  async requiredChecks(ref: PullRequestRef, baseRef: string) {
    const branch = encodeURIComponent(baseRef);
    const protection = (await this.request<{ protection?: { required_status_checks?: { contexts?: string[]; checks?: Array<{ context: string }> } } }>("GET", `${this.repo(ref)}/branches/${branch}`)).protection?.required_status_checks;
    const names = [...(protection?.contexts ?? []), ...(protection?.checks ?? []).map((check) => check.context)];
    try {
      const rules = await this.pages<{ type: string; parameters?: { required_status_checks?: Array<{ context: string }> } }>(`${this.repo(ref)}/rules/branches/${branch}`, (body) => body);
      for (const rule of rules) if (rule.type === "required_status_checks") names.push(...(rule.parameters?.required_status_checks ?? []).map((check) => check.context));
    } catch (error) {
      // GitHub answers this way where the repository's plan has no rulesets.
      if (!(error instanceof GithubError) || !["PERMISSION", "NOT_FOUND"].includes(error.reason)) throw error;
    }
    return [...new Set(names)];
  }

  async checkResults(ref: PullRequestRef, headSha: string) {
    const commit = `${this.repo(ref)}/commits/${headSha}`;
    const runs = await this.pages<{ name: string; status: string; conclusion: string | null; html_url?: string | null }>(`${commit}/check-runs`, (body) => (body as { check_runs?: unknown }).check_runs);
    const contexts = await this.pages<{ context: string; state: string; target_url?: string | null }>(`${commit}/status`, (body) => (body as { statuses?: unknown }).statuses);
    return [
      ...runs.map((run) => ({ name: run.name, status: runStatus(run.status, run.conclusion), detailsUrl: checkUrl(run.html_url) })),
      ...contexts.map((status) => ({ name: status.context, status: contextStatus(status.state), detailsUrl: checkUrl(status.target_url) })),
    ];
  }

  /** GitHub itself refuses when `headSha` is no longer the head, so a push at the last moment is never merged. */
  async merge(ref: PullRequestRef, headSha: string, method: MergeMethod) {
    await this.request("PUT", `${this.repo(ref)}/pulls/${ref.number}/merge`, { sha: headSha, merge_method: method });
  }

  private repo(ref: PullRequestRef) { return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repository)}`; }

  private async pages<T>(path: string, items: (body: unknown) => unknown): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const batch = items(await this.request("GET", `${path}?per_page=${PAGE_SIZE}&page=${page}`));
      if (!Array.isArray(batch)) throw new GithubError("NETWORK", "GitHub returned an unexpected answer");
      all.push(...batch as T[]);
      if (batch.length < PAGE_SIZE) return all;
    }
    // Guessing from part of the results could hide a failure.
    throw new GithubError("NETWORK", "GitHub returned more results than the Merge Worker can read");
  }

  private async request<T>(method: "GET" | "PUT", path: string, body?: object): Promise<T> {
    return this.send<T>(method, path, await this.token(), body);
  }

  private async token() {
    const { credentials } = this;
    if ("token" in credentials) return credentials.token;
    if (this.installation && this.installation.expiresAt - this.now() > 5 * 60_000) return this.installation.token;
    const seconds = Math.floor(this.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 30, exp: seconds + 540, iss: credentials.appId })}`;
    let signature: string;
    try { signature = createSign("RSA-SHA256").update(unsigned).sign(credentials.privateKey, "base64url"); }
    catch { throw new GithubError("AUTHENTICATION", "The GitHub App private key could not be read"); }
    const answer = await this.send<{ token?: string; expires_at?: string }>("POST", `/app/installations/${credentials.installationId}/access_tokens`, `${unsigned}.${signature}`);
    const expiresAt = Date.parse(answer.expires_at ?? "");
    if (!answer.token || Number.isNaN(expiresAt)) throw new GithubError("AUTHENTICATION", "GitHub did not issue an installation token");
    this.installation = { token: answer.token, expiresAt };
    return answer.token;
  }

  private async send<T>(method: "GET" | "PUT" | "POST", path: string, bearer: string, body?: object): Promise<T> {
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${API}${path}`, {
        method,
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "taskforge-merge-worker", authorization: `Bearer ${bearer}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(method === "PUT" ? MERGE_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") throw new GithubError("TIMEOUT", "GitHub did not answer in time");
      throw new GithubError("NETWORK", "GitHub could not be reached");
    }
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!response.ok) {
      const said = (data as { message?: unknown } | null)?.message;
      const message = redact(typeof said === "string" ? said : `GitHub returned HTTP ${response.status}`).slice(0, 300);
      if (response.status === 401) this.installation = null;
      throw new GithubError(failureReason(response, message), response.status >= 300 && response.status < 400 ? "The repository was renamed or moved" : message);
    }
    if (typeof data !== "object" || data === null) throw new GithubError("NETWORK", "GitHub did not return JSON");
    return data as T;
  }
}

function failureReason({ status, headers }: Response, message: string): MergeFailureReason {
  if (status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after") || /rate limit/i.test(message)))) return "RATE_LIMIT";
  if (status === 401) return "AUTHENTICATION";
  if (status === 403) return "PERMISSION";
  if (status === 404 || (status >= 300 && status < 400)) return "NOT_FOUND";
  if (status === 409) return "STALE_HEAD";
  if (status === 405 || status === 422) return "NOT_MERGEABLE";
  return "NETWORK";
}
