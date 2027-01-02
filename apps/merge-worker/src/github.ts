import { parseDeliveryMonitorPullRequestUrl, type TaskGate } from "@taskforge/contracts";

type PullRequest = { changed_files?: number; additions?: number; deletions?: number; state: string; merged: boolean; draft: boolean; mergeable?: boolean | null; mergeable_state?: string; head: { sha: string }; base: { ref: string; sha?: string } };
type RequiredCheck = { context: string; app_id?: number | null };
type CheckRun = { name: string; head_sha: string; status: string; conclusion: string | null; app: { id: number }; html_url: string };
type CommitStatus = { context: string; state: string; target_url: string | null };

/** No GitHub response bodies enter logs: they may contain private repository data. */
export class GithubError extends Error {
  constructor(readonly status: number) { super(`GitHub request failed (${status})`); }
}

export class GithubClient {
  constructor(private readonly token: string | (() => Promise<string>), private readonly fetcher: typeof fetch = fetch) {}
  private async request(path: string, init: RequestInit = {}, allowMissing = false): Promise<any> {
    const token = typeof this.token === "string" ? this.token : await this.token();
    const response = await this.fetcher(`https://api.github.com${path}`, { ...init, signal: AbortSignal.timeout(30_000), redirect: "error", headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "content-type": "application/json", "X-GitHub-Api-Version": "2022-11-28" } });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new GithubError(response.status);
    return response.json();
  }
  private root(url: string) {
    const pr = parseDeliveryMonitorPullRequestUrl(url);
    if (!pr) throw new Error("Unsupported GitHub PR URL");
    return { repo: `/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repository)}`, number: pr.number };
  }
  async pullRequest(url: string): Promise<PullRequest> {
    const { repo, number } = this.root(url);
    return this.request(`${repo}/pulls/${number}`);
  }
  private async pages(path: string, key?: string): Promise<any[]> {
    const all: any[] = [];
    for (let page = 1; page <= 100; page++) {
      const body = await this.request(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const items = key ? body[key] : body;
      if (!Array.isArray(items)) throw new Error("Invalid GitHub page");
      all.push(...items);
      if (items.length < 100) return all;
    }
    throw new Error("GitHub pagination limit exceeded");
  }
  async diff(url: string, pr: PullRequest) {
    const { repo, number } = this.root(url);
    const files = await this.pages(`${repo}/pulls/${number}/files`);
    const current = await this.pullRequest(url);
    const lines = files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
    if (current.head.sha !== pr.head.sha || current.base.ref !== pr.base.ref || !pr.base.sha || current.base.sha !== pr.base.sha ||
        files.length !== pr.changed_files || new Set(files.map(file => file.filename)).size !== files.length ||
        lines !== (pr.additions ?? NaN) + (pr.deletions ?? NaN)) throw new Error("Incomplete or stale GitHub diff");
    const paths = files.flatMap(file => file.status === "renamed" ? [file.filename, file.previous_filename] : [file.filename]);
    return { paths, files: files.length, lines };
  }
  async evidence(url: string, pr: PullRequest): Promise<Pick<TaskGate, "headSha" | "requiredChecks" | "checks"> & { pullRequestUrl: string; baseRef: string; mergeConflict?: boolean }> {
    const { repo } = this.root(url);
    const base = encodeURIComponent(pr.base.ref), head = encodeURIComponent(pr.head.sha);
    // A 404 on classic protection can mean rulesets are used instead. A 403 fails closed.
    const protection = await this.request(`${repo}/branches/${base}/protection/required_status_checks`, {}, true);
    const rules = await this.pages(`${repo}/rules/branches/${base}`);
    const required: RequiredCheck[] = [...(protection?.checks ?? [])];
    for (const context of protection?.contexts ?? []) if (!required.some((c) => c.context === context)) required.push({ context });
    for (const rule of rules) if (rule.type === "required_status_checks") for (const check of rule.parameters?.required_status_checks ?? []) required.push({ context: check.context, app_id: check.integration_id });
    if (!required.length) throw new Error("At least one GitHub required check must be configured");
    const runs = await this.pages(`${repo}/commits/${head}/check-runs?filter=latest`, "check_runs") as CheckRun[];
    // The statuses endpoint orders newest first. Keep only the latest for each context.
    const statuses = await this.pages(`${repo}/commits/${head}/statuses`) as CommitStatus[];
    const names = [...new Set(required.map((c) => c.context))];
    const checks = names.map((name) => {
      const requirements = required.filter((c) => c.context === name);
      const matching = runs.filter((run) => run.name === name && run.head_sha === pr.head.sha);
      const status = statuses.find((status) => status.context === name);
      const results = requirements.map((requirement): "PASS" | "FAIL" | "PENDING" => {
        const checkRuns = matching.filter((run) => requirement.app_id == null || requirement.app_id === -1 || run.app.id === requirement.app_id);
        // A context can be both a check run and a legacy status; both must pass.
        const states = checkRuns.map((run) => run.status !== "completed" ? "PENDING" : ["success", "neutral", "skipped"].includes(run.conclusion ?? "") ? "PASS" : "FAIL");
        if (status && (requirement.app_id == null || requirement.app_id === -1)) states.push(status.state === "success" ? "PASS" : status.state === "pending" ? "PENDING" : "FAIL");
        return states.includes("FAIL") ? "FAIL" : !states.length || states.includes("PENDING") ? "PENDING" : "PASS";
      });
      return { name, headSha: pr.head.sha, status: results.includes("FAIL") ? "FAIL" as const : results.includes("PENDING") ? "PENDING" as const : "PASS" as const, detailsUrl: matching[0]?.html_url ?? status?.target_url ?? null };
    });
    // GitHub reports null while it still works this out, so leave the answer out until it is known.
    const mergeConflict = pr.mergeable === true ? false : pr.mergeable === false && pr.mergeable_state === "dirty" ? true : undefined;
    return { headSha: pr.head.sha, pullRequestUrl: url, baseRef: pr.base.ref, ...(mergeConflict === undefined ? {} : { mergeConflict }), requiredChecks: names, checks };
  }
  async merge(url: string, headSha: string): Promise<void> {
    const { repo, number } = this.root(url);
    const result = await this.request(`${repo}/pulls/${number}/merge`, { method: "PUT", body: JSON.stringify({ sha: headSha, merge_method: "squash" }) });
    if (result.merged !== true) throw new Error("GitHub did not confirm the merge");
  }
}
