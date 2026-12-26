import { parseDeliveryMonitorPullRequestUrl, type GateCheck, type GateCheckStatus, type MergeQueueItem } from "@taskforge/contracts";
import { GithubError, type CheckResult, type Github, type MergeMethod, type PullRequest, type PullRequestRef } from "./github.js";
import { ApiError, redact, type TaskForge } from "./taskforge.js";

const REQUIRED_CHECKS_TTL_MS = 5 * 60_000;
/** Limits of TaskForge's evidence endpoint. */
const MAX_CHECKS = 200;
const MAX_NAME_LENGTH = 160;
const SEVERITY: Record<GateCheckStatus, number> = { PASS: 0, PENDING: 1, FAIL: 2 };

/**
 * One result per check. Several apps can report the same name, and then the worst result counts. A required check that
 * has not reported is pending. Required checks come first, so the limit never drops one.
 */
export function gateChecks(required: string[], results: CheckResult[], headSha: string): GateCheck[] {
  const reported = new Map<string, GateCheck>();
  for (const result of results) {
    const name = result.name.trim();
    if (!name || name.length > MAX_NAME_LENGTH) continue;
    const known = reported.get(name);
    if (!known || SEVERITY[result.status] > SEVERITY[known.status]) reported.set(name, { ...result, name, headSha });
  }
  // A fixed order keeps unchanged evidence identical from one cycle to the next.
  const optional = [...reported.keys()].filter((name) => !required.includes(name)).sort();
  return [...required, ...optional].slice(0, MAX_CHECKS).map((name) => reported.get(name) ?? { name, status: "PENDING", headSha, detailsUrl: null });
}

export interface MergeWorkerOptions { requiredChecks: string[]; method: MergeMethod }

/** Reports CI results to TaskForge and merges what a person authorized. TaskForge and GitHub hold all state. */
export class MergeWorker {
  private readonly problems = new Map<string, string>();
  private readonly requiredChecks = new Map<string, { names: string[]; readAt: number }>();

  constructor(private readonly taskforge: TaskForge, private readonly github: Github, private readonly options: MergeWorkerOptions, private readonly log: (message: string) => void, private readonly now = Date.now) {}

  /** Returns false when something could not be checked. */
  async runCycle(signal?: AbortSignal): Promise<boolean> {
    let items: MergeQueueItem[];
    try {
      items = await this.taskforge.queue();
      this.solved("TaskForge");
    } catch (error) {
      this.problem("TaskForge", error);
      return false;
    }
    let ok = true;
    for (const item of items) {
      if (signal?.aborted) break;
      try {
        await this.process(item);
        this.solved(item.taskKey);
      } catch (error) {
        // One broken pull request must not stop the others.
        this.problem(item.taskKey, error);
        ok = false;
        if (error instanceof GithubError && error.reason === "RATE_LIMIT") break;
      }
    }
    return ok;
  }

  async run(pollIntervalMs: number, signal: AbortSignal) {
    while (!signal.aborted) {
      await this.runCycle(signal);
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, pollIntervalMs);
        signal.addEventListener("abort", done);
      });
    }
  }

  private async process(item: MergeQueueItem) {
    const ref = parseDeliveryMonitorPullRequestUrl(item.pullRequestUrl);
    if (!ref) throw new Error("The pull request URL is not a GitHub pull request");
    const pullRequest = await this.github.pullRequest(ref);
    // Also finishes a merge this worker started before it stopped, and one somebody made on GitHub.
    if (pullRequest.merged) return this.confirm(item, pullRequest);

    const { headSha, baseRef } = pullRequest;
    const required = await this.required(ref, baseRef);
    if (!required.length) throw new Error(`No check is required for ${baseRef}, so nothing can be merged. Require one on GitHub or set MERGE_WORKER_REQUIRED_CHECKS`);
    const checks = gateChecks(required, await this.github.checkResults(ref, headSha), headSha);
    const gate = await this.taskforge.record(item.taskId, { headSha, pullRequestUrl: ref.url, baseRef, requiredChecks: required, checks });

    if (gate.mergedHeadSha !== headSha || (gate.mergeStatus !== "AUTHORIZED" && gate.mergeStatus !== "MERGING")) return;
    if (checks.some((check) => required.includes(check.name) && check.status !== "PASS")) return;
    // TaskForge checks every rule again and lets only one worker continue.
    try { await this.taskforge.start(item.taskId, headSha); }
    catch (error) {
      // An attempt whose outcome is still open. It may be repeated once it has timed out.
      if (gate.mergeStatus === "MERGING" && error instanceof ApiError && error.refused) return;
      throw error;
    }
    await this.merge(item, ref, headSha, baseRef);
  }

  private async merge(item: MergeQueueItem, ref: PullRequestRef, headSha: string, baseRef: string) {
    let current: PullRequest;
    try {
      // GitHub guards the head commit during the merge but not the target branch, so look once more.
      current = await this.github.pullRequest(ref);
      if (!current.merged) assertUnchanged(current, headSha, baseRef);
    } catch (error) {
      if (!(error instanceof GithubError)) throw error;
      return this.fail(item, headSha, error);
    }
    if (current.merged) return this.confirm(item, current);

    let failure: GithubError | null = null;
    try { await this.github.merge(ref, headSha, this.options.method); }
    catch (error) {
      if (!(error instanceof GithubError)) throw error;
      if (!error.outcomeUnknown) return this.fail(item, headSha, error);
      failure = error;
    }
    // Only the pull request itself proves the merge. If it cannot be read now, the task keeps showing the merge as
    // under way and the next cycle looks again.
    const result = await this.github.pullRequest(ref);
    if (result.merged) return this.confirm(item, result);
    if (failure) return this.fail(item, headSha, failure);
    this.log(`${item.taskKey}: GitHub accepted the merge but does not show it yet`);
  }

  private async confirm(item: MergeQueueItem, { headSha, mergeCommitSha }: PullRequest) {
    await this.taskforge.finish(item.taskId, { outcome: "MERGED", headSha, pullRequestUrl: item.pullRequestUrl, mergeCommitSha });
    this.log(`${item.taskKey}: merged at ${headSha.slice(0, 12)}`);
  }

  /** A person sees the reason on the task and decides whether to try again. */
  private async fail(item: MergeQueueItem, headSha: string, error: GithubError) {
    await this.taskforge.finish(item.taskId, { outcome: "FAILED", headSha, reason: error.reason, detail: error.message || null });
    this.log(`${item.taskKey}: not merged (${error.reason}) ${redact(error.message)}`.trimEnd());
    if (error.reason === "RATE_LIMIT") throw error;
  }

  private async required(ref: PullRequestRef, baseRef: string) {
    const key = `${ref.owner}/${ref.repository}#${baseRef}`;
    const cached = this.requiredChecks.get(key);
    if (cached && this.now() - cached.readAt < REQUIRED_CHECKS_TTL_MS) return cached.names;
    const names = [...new Set([...await this.github.requiredChecks(ref, baseRef), ...this.options.requiredChecks].map((name) => name.trim()))].sort();
    this.requiredChecks.set(key, { names, readAt: this.now() });
    return names;
  }

  /** Report each problem once, not on every cycle. */
  private problem(scope: string, error: unknown) {
    const message = redact(error instanceof Error ? error.message : "Unknown error");
    if (this.problems.get(scope) !== message) this.log(`${scope}: ${message}`);
    this.problems.set(scope, message);
  }

  private solved(scope: string) {
    if (this.problems.delete(scope)) this.log(`${scope}: working again`);
  }
}

function assertUnchanged(current: PullRequest, headSha: string, baseRef: string) {
  if (current.state === "closed") throw new GithubError("CLOSED", "");
  if (current.draft) throw new GithubError("DRAFT", "");
  if (current.headSha !== headSha) throw new GithubError("STALE_HEAD", "");
  if (current.baseRef !== baseRef) throw new GithubError("NOT_MERGEABLE", `the target branch changed from ${baseRef} to ${current.baseRef}`);
}
