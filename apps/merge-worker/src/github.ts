import { parseDeliveryMonitorPullRequestUrl, type ReviewFeedback, type TaskGate } from "@taskforge/contracts";

type PullRequest = { node_id?: string; changed_files?: number; additions?: number; deletions?: number; state: string; merged: boolean; draft: boolean; mergeable?: boolean | null; mergeable_state?: string; head: { sha: string }; base: { ref: string; sha?: string } };
type RequiredCheck = { context: string; app_id?: number | null };
type CheckRun = { name: string; head_sha: string; status: string; conclusion: string | null; app: { id: number }; html_url: string };
type CommitStatus = { context: string; state: string; target_url: string | null };

/** No GitHub response bodies enter logs: they may contain private repository data. */
export class GithubError extends Error {
  constructor(readonly status: number) { super(`GitHub request failed (${status})`); }
}

const loginKey = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");

export class GithubClient {
  constructor(private readonly token: string | (() => Promise<string>), private readonly fetcher: typeof fetch = fetch, private readonly botReviews: string = "", private readonly botLogin?: string) {}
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

  async feedback(url: string, head: string): Promise<ReviewFeedback[]> {
    const { repo, number } = this.root(url);
    const reviews = await this.pages(`${repo}/pulls/${number}/reviews`);
    // REST lists reviews chronologically. Each approval or dismissal clears that author's batch.
    const requests = new Map<string, typeof reviews>();
    for (const review of reviews) {
      const login = review.user?.login;
      if (!login) continue;
      if (review.state === "APPROVED" || review.state === "DISMISSED") requests.delete(login);
      if (review.state === "CHANGES_REQUESTED" && review.node_id) {
        const batch = requests.get(login) ?? [];
        batch.push(review);
        requests.set(login, batch);
      }
    }
    const accepted = new Map<string, string>();
    const feedback: ReviewFeedback[] = [];
    for (const [login, batch] of requests) {
      const review = batch[0];
      const bot = review.user.type === "Bot" || /\[bot\]$/i.test(login);
      // App bots have no collaborator permission. Only explicitly trusted bots bypass it.
      const trusted = bot && this.botReviews.split(",").some(entry =>
        /\[bot\]$/i.test(entry.trim()) && loginKey(entry.trim()) === loginKey(login));
      if (!trusted) {
        if (bot ? this.botReviews !== "true" : review.user.type !== "User") continue;
        const access = await this.request(`${repo}/collaborators/${encodeURIComponent(login)}/permission`, {}, true);
        if (!["admin", "maintain", "write"].includes(access?.permission)) continue;
      }
      // Re-poll outstanding requests across pushes, including while a repair is busy.
      for (const request of batch) {
        accepted.set(request.node_id, loginKey(login));
        if (request.body?.trim()) feedback.push({ sourceId: request.node_id, body: request.body, filePath: null, lineNumber: null });
      }
    }
    if (!accepted.size) return [];
    // REST line positions cannot distinguish a resolved thread from an open one.
    const { owner, repository } = parseDeliveryMonitorPullRequestUrl(url)!;
    const query = `query($owner:String!, $repository:String!, $number:Int!, $after:String) {
      repository(owner:$owner,name:$repository) { pullRequest(number:$number) {
        headRefOid reviewThreads(first:100,after:$after) {
          pageInfo { hasNextPage endCursor }
          nodes { isResolved isOutdated path line comments(first:1) {
            nodes { id body author { login } pullRequestReview { id } }
          } }
        }
      } }
    }`;
    let after: string | null = null;
    for (let page = 0; page < 100; page++) {
      const result = await this.request("/graphql", { method: "POST", body: JSON.stringify({ query, variables: { owner, repository, number: Number(number), after } }) });
      const pr = result.data?.repository?.pullRequest;
      if (result.errors?.length || pr?.headRefOid !== head) throw new Error("Cannot verify review threads for this head");
      const threads = pr.reviewThreads;
      for (const thread of threads.nodes) {
        if (thread.isResolved !== false || thread.isOutdated !== false) continue;
        const comment = thread.comments.nodes[0];
        if (!comment?.author?.login || accepted.get(comment.pullRequestReview?.id) !== loginKey(comment.author.login) || !comment.body?.trim()) continue;
        feedback.push({ sourceId: comment.id, body: comment.body, filePath: thread.path, lineNumber: thread.line });
      }
      if (!threads.pageInfo.hasNextPage) return feedback;
      after = threads.pageInfo.endCursor;
    }
    throw new Error("GitHub review pagination limit exceeded");
  }

  async evidence(url: string, pr: PullRequest): Promise<Pick<TaskGate, "headSha" | "requiredChecks" | "checks"> & { pullRequestUrl: string; baseRef: string; strict: boolean; mergeConflict?: boolean }> {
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
    const strict = protection?.strict === true || rules.some(rule => rule.type === "required_status_checks" && rule.parameters?.strict_required_status_checks_policy === true);
    return { strict, headSha: pr.head.sha, pullRequestUrl: url, baseRef: pr.base.ref, ...(mergeConflict === undefined ? {} : { mergeConflict }), requiredChecks: names, checks };
  }
  private async graphql(query: string, variables: object) {
    const result = await this.request("/graphql", { method: "POST", body: JSON.stringify({ query, variables }) });
    if (result.errors?.length || !result.data) throw new Error("GitHub queue query failed");
    return result.data;
  }

  async target(url: string, pr: PullRequest) {
    const { repo } = this.root(url);
    const { owner, repository } = parseDeliveryMonitorPullRequestUrl(url)!;
    const data = await this.graphql(`query($owner:String!, $name:String!, $branch:String!, $ref:String!, $id:ID!) {
      repository(owner:$owner,name:$name) { mergeQueue(branch:$branch) { id } ref(qualifiedName:$ref) { target { oid } } }
      node(id:$id) { ... on PullRequest { mergeQueueEntry { position } } }
    }`, { owner, name: repository, branch: pr.base.ref, ref: "refs/heads/" + pr.base.ref, id: pr.node_id });
    const sha = data.repository.ref.target.oid;
    if (!sha || !data.node) throw new Error("Missing GitHub target");
    if (data.repository.mergeQueue) return { sha, native: true, queued: Boolean(data.node.mergeQueueEntry), current: false };
    const comparison = await this.request(`${repo}/compare/${sha}...${pr.head.sha}?per_page=1`);
    return { sha, native: false, queued: false, current: comparison.merge_base_commit?.sha === sha };
  }

  async enqueue(pr: PullRequest) {
    const result = await this.graphql(`mutation($input:EnqueuePullRequestInput!) {
      enqueuePullRequest(input:$input) { mergeQueueEntry { position } }
    }`, { input: { pullRequestId: pr.node_id, expectedHeadOid: pr.head.sha } });
    if (!result.enqueuePullRequest?.mergeQueueEntry) throw new Error("Queue entry missing");
  }

  async update(url: string, head: string) {
    const { repo, number } = this.root(url);
    await this.request(`${repo}/pulls/${number}/update-branch`, { method: "PUT", body: JSON.stringify({ expected_head_sha: head }) });
  }

  async verifiedUpdate(url: string, head: string, previous: string, target: string) {
    const { repo } = this.root(url);
    const commit = await this.request(`${repo}/commits/${head}`);
    return Boolean(this.botLogin?.endsWith("[bot]")) && commit.author?.type === "Bot"
      && commit.author.login === this.botLogin && commit.sha === head && commit.commit.verification.verified === true && commit.committer?.login === "web-flow"
      && commit.parents.length === 2 && commit.parents[0].sha === previous && commit.parents[1].sha === target;
  }

  async merge(url: string, headSha: string): Promise<void> {
    const { repo, number } = this.root(url);
    const result = await this.request(`${repo}/pulls/${number}/merge`, { method: "PUT", body: JSON.stringify({ sha: headSha, merge_method: "squash" }) });
    if (result.merged !== true) throw new Error("GitHub did not confirm the merge");
  }
}
