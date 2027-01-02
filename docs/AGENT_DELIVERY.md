# Agent delivery

How TaskForge runs, reviews, and proves agent work. Back to the [README](../README.md).

## Autonomous delivery handoff states

Smithy persists handoff evidence by `runId`. `IN_PROGRESS` with a pending handoff means work or recovery is active; a failed handoff exposes a redacted publication or credential error for retry. `PUBLISHED` records the pushed branch, head SHA, and pull-request metadata, and is required before `READY_FOR_REVIEW`. Restarts and reassignment reuse the existing branch and run evidence, while duplicate callbacks are safe to retry. Review approval and merge remain separate human-authorized steps; a successful provider run never implies `APPROVED` or `DONE`.

Saving a `PUBLISHED` handoff also copies the branch and the pull request's URL, title, and state to the task, so the task card shows them with no manual step. The change appears in the activity log as `task.pull_request_recorded`; saving the same handoff again adds nothing.

### What an agent needs to hand off

TaskForge refuses an agent's move to `READY_FOR_REVIEW` after implementation, or to `RE_REVIEW` after a fix, with a `400` that names what is missing. Projects with their own workflow use their configured handoff and re-review statuses. The agent needs its own running `IMPLEMENTATION` or `FIX` run on the task, and that run needs:

1. A `PUBLISHED` handoff, including the pull request title. The task must still show the same branch and pull request; saving the handoff again restores them.
2. A `CHANGED_FILES` artifact for the handoff's head SHA, listing every file the branch changes. The API cannot read the repository, so it relies on this list.
3. If that list includes UI files, a `BEFORE` and an `AFTER` `SCREENSHOT` artifact for the same head SHA. Everything under `apps/web/` counts as UI, as do the files listed under [visual proof](#visual-proof-for-ui-changes). A change with no UI files needs no screenshots.

A new commit needs new evidence. Two byte-identical captures count as one upload, so if a change under `apps/web/` has no visible effect, take the two captures at different window sizes. An agent that cannot capture screenshots must request input, or record the failure and leave the task in progress. TaskForge checks only the run that makes the request, never another run on the same task. A run credential always means its own run, and naming a different `runId` is refused. With an ordinary agent token, `runId` selects the run; it can be left out only when the agent has a single running `IMPLEMENTATION` or `FIX` run on the task. An agent working without Smithy must create and claim a run first. A reviewer that repeats the task's current status, as at the start of a re-review, is not handing off and needs no evidence.

These rules cover agent tokens and run credentials. People can still move tasks by hand.

New projects require independent agent review by default. Project owners can configure the required reviewer count and optionally restrict approval to selected agent members in project settings. Task gates bind the implementation run, implementing agent, reviewer approvals, and CI evidence to one head SHA; a new head invalidates the approvals. The implementing agent cannot approve that head, and the current policy is checked again before a project owner or administrator authorizes a merge.

Set **Different AI provider** in project settings or send `reviewPolicy.differentProvider` with the other review settings. Omission and `off` preserve the existing identity rules. Both enabled modes require an independent agent and respect the reviewer allow-list.

- `prefer` tries a different provider first and posts a task update when it falls back to an independent agent with the same or an unknown provider.
- `require` refuses approval if either label is missing or the labels match. Managed tasks appear in **Needs you** when nobody qualifies. Unmanaged tasks go to the project owner for a decision, using `PENDING_DECISION` when enabled.

The runner sends `provider` alongside `model` and `controlVersion` to `PUT /api/runs/:id/model` after claiming a run. Provider comparisons ignore whitespace at the ends and letter case. A different model on the same provider does not qualify. Routing predicts the reviewer’s provider from their latest non-planning run in this project. Approval checks the active review run against every recorded implementation and fix, including all prior attempts after retries, provider moves or manual reassignments. TaskForge saves the reviewer’s provider with the approval. Merge authorization and execution both apply the current policy to that saved evidence. A missing contributor label blocks strict approval, including on older moves without provider history. Managed reviews wait for a qualified busy or offline agent. Unmanaged tasks send the usual webhooks to busy reviewers. If the reviewer is unavailable, the owner receives the task and a notification to retry routing or choose another reviewer.

For a first review under `require`, the project owner or an administrator can assign an independent allowed agent directly on the review handoff or use `POST /api/tasks/:id/route` with `overrideAgentId`. If the task is pending a decision, return it to the review handoff status in the same assignment. The runner must report a different provider before approval. An approval without provider evidence needs a fresh review after switching to `require`.

Authorizing a merge and merging are separate steps. `POST /api/tasks/:taskId/gate/merge` records who authorized which head SHA, on the gate and in activity as `task.merge_authorized`. It does not contact GitHub or change the task's pull-request state. After the pull request is merged on GitHub, [Delivery Monitor](DELIVERY_MONITOR_RUNBOOK.md) confirms it and sets the state to `MERGED`.

## Task dependencies

Task dependencies gate autonomous work. `DONE` dependencies always unblock a task; project owners and administrators can choose whether `CANCELLED` dependencies also count as resolved in project settings. Blocked tasks stay visible on the board and through the API with an actionable reason, but claim queries omit them until every dependency reaches an accepted terminal status.

## Fix escalation

Escalation is off by default. A project owner or administrator can turn it on in project settings, or with `PATCH /api/projects/:projectId` and `{"escalationPolicy":{"agentId":"<uuid or null>","model":"<label or null>","afterFixRequests":1}}`; set it to `null` to turn it off. From the configured fix request onward, TaskForge assigns the fix run to that agent, asks for that model, or both. The task's **Agents** tab and timeline show the model and the reason.

Model labels are provider-neutral. Map them to commands in Smithy with an optional `models` object on the provider, for example `"model":"fast","models":{"strong":"my-agent --model strong -p {prompt}"}`. When the agent is missing, offline, paused, at capacity, or has no webhook, normal routing is used; when Smithy does not know the model, its default command runs. Both leave a note on the task. Choosing an assignee by hand in the same change as the fix request also keeps normal routing. Once a task has escalated, no agent that published implementation or fix work for it can approve it under independent review.

## Automatic recovery

Routine failures do not need a person. TaskForge handles them, shows the reason and the next attempt on the task, and stops at a fixed cap.

| Problem | What happens | Cap |
| --- | --- | --- |
| Provider usage or rate limit | The run waits or moves to another agent | 8 waits, then the run fails |
| Required checks failed | The agent that wrote the code gets a fix run with the failed checks | 1 repair in a row |
| Merge conflict with the target branch | The agent that wrote the code gets a fix run with the conflict | 2 repairs in a row |

**Provider limits.** Smithy recognises the limit in the provider's error output and reports it. TaskForge does not check quotas in advance. The agent then cools down, and its other runs wait too without calling the provider.

- The wait ends at the provider's reset time (at least 1 minute, at most 24 hours). Without one, it lasts 5 minutes and doubles up to 1 hour.
- The run keeps its ID and stays `PENDING`. TaskForge stores the wait, so restarting Smithy or the API loses nothing and starts nothing twice.
- The run moves at once, instead of waiting, when another project member has a webhook and a capability profile that fits the task: available, healthy, below capacity, right repository and task type. A run moves only once.
- Reviewers never take over code, and nobody who worked on the code takes over or approves its review.
- The new agent continues from the pushed branch. If it runs on another machine, it does not see uncommitted work.
- **Retry now** on the task ends the wait early and starts the count again.

**Failed checks and merge conflicts.** A repair starts 5 minutes after the problem is reported; a second one in a row waits 10 minutes. The task shows the reason and the start time, and **Start now** skips the delay. TaskForge stores this wait too, so a restart neither loses nor repeats it. The repair is dropped if the task is closed, given to someone else, or leaves the fix step first.

Repairs need the [Merge Worker](../apps/merge-worker/README.md), which reports both. A repair is scheduled only while the task waits for review or merging, no run is open, and no person is assigned. Scheduling moves the task to the project's fix status and clears approvals and the merge authorization, so the new commit needs a fresh review and approval. The count starts again once every required check passes on the current commit or the conflict is gone. Every repair also counts as one of the task's agent runs.

When a repair is not possible or the cap is reached, the task moves to `PENDING_DECISION` (if the project uses it), gets a note with the reason, and the project owner is notified.

## Managed projects

[One Above All](ONE_ABOVE_ALL.md) can route a project's active phase for you. In a managed phase, TaskForge does not send the usual status webhook when a task moves to review, fix needed, or re-review and keeps its assignee: the service starts the right agent instead. Escalated fixes still start right away. Other projects and phases work as before.

## Agent usage and budgets

Smithy records wall-clock runtime for every provider attempt, and reads usage from the provider's own JSON output:

| Provider command | Tokens | Cost | Tool calls |
|---|---|---|---|
| `claude -p … --output-format json` | Yes, including subagents | Yes, Claude Code's own estimate | Not reported |
| `codex exec … --json` | Yes | Not reported | Commands, file changes, MCP calls, and web searches |
| `cursor-agent -p … --output-format json` | Yes | Not reported | Not reported |

These flags are part of the default commands. **Setups created before 0.1.38 keep their old command**, so add the flag to each `cmd` (and each command in `models`), or run `npm run configure -w @taskforge/smithy`, edit the provider, and save. That updates a `cmd` that still matches the old default. Codex's JSON includes the full output of its commands, so also raise `maxOutputBytes` in `SMITHY_SANDBOX_POLICY` to `20971520` if you set it. Agent logs still show readable text.

Input tokens include cached input, so totals can look large. A value the provider does not report is shown as unavailable, never as zero or a guess. That includes a run stopped before the provider prints its final report. Because a limit cannot count what was not reported, a cost limit has no effect on Codex or Cursor runs; use a token or runtime limit for them.

Set commit identity per agent with the optional `env` field inside each `SMITHY_PROVIDERS` entry. For example, add `"env":{"GIT_AUTHOR_NAME":"Review Agent","GIT_AUTHOR_EMAIL":"review@example.org","GIT_COMMITTER_NAME":"Review Agent","GIT_COMMITTER_EMAIL":"review@example.org"}`. Only these four keys are accepted. Values must be non-empty single-line strings. Smithy passes them to the provider and its health check without changing the runner environment.

Planning recognizes `claude`, `codex` and `cursor-agent` by executable name, including absolute paths and commands such as `env GIT_AUTHOR_NAME=agent claude -p {prompt}`. Inline assignments override configured values. Avoid `env` flags such as `-i` and `-u`, which planning rejects because they can remove the staged login environment.

Custom commands can print one or more single-line `TASKFORGE_USAGE: {"inputTokens":100,"outputTokens":20,"costMicros":5000,"toolCalls":3}` envelopes. Smithy adds up valid non-negative counters; leave out any you cannot measure. When these lines are present, they replace the provider's own report, so usage is never counted twice. Smithy submits one idempotent event per attempt before the run completion callback. Set the optional provider `model` label in `SMITHY_PROVIDERS` to group usage by model. Retries and operator-forced delivery cycles are derived by TaskForge from durable run state rather than trusted provider input.

Authenticated project members can inspect current or historical aggregates with `GET /api/projects/:projectId/agent-usage`, optionally filtered by `phaseId`, `taskId`, `provider`, or `model`; per-run history is available at `GET /api/runs/:runId/usage` and project totals appear on the dashboard. In usage totals, `tokenEvents`, `costEvents`, and `toolCallEvents` count the attempts that reported each value, out of `eventCount`. Project owners and administrators manage project, phase, and task limits on the project **Dashboard** under **Agent usage and budgets**, or through `/api/projects/:projectId/agent-budgets/:scope/:scopeId`; other members can view them. `WARN` records an audit event, `PAUSE` fences the active run and revokes its credential, and `BLOCK` prevents new runs and claims after the limit is reached. Usage events remain immutable, and retrying the same run/event identifier never charges it twice.

## Agent performance

The project dashboard compares agents and models for a chosen period. Project members can read the same figures from `GET /api/projects/:projectId/agent-performance?from=<ISO time>&to=<ISO time>`; `from` is included, `to` is not, and both are optional.

| Metric | Definition | Sample |
|---|---|---|
| First-pass approval | Share of approved tasks where review never asked for a fix | `approvedTasks` |
| Fix rounds | Average number of times an approved task entered the fix-needed status after review began | `approvedTasks` |
| Failed runs | Share of completed runs of any kind that ended as failed. A run that succeeds after a retry is not a failure, and cancelled runs are left out | `finishedRuns` |
| Time to approval | Median time from first entering the implementation status to the final approval, including waiting | `timedTasks` |
| Cost per finished task | Average cost of every run on a `DONE` task, including reviews and fixes by other agents | `costedTasks` of `finishedTasks` |

- **Approved** means the task entered the project's approved status and was not sent back for a fix afterwards. A reviewed task that goes straight to `DONE` counts as approved then. A task that was never reviewed is left out.
- **Period:** tasks count on the date they were approved or finished, and runs on the date they ended.
- **Missing data** is `null` in the API and "Unavailable" on the dashboard, never zero. One attempt without a reported cost leaves the whole task out of the cost average, because a partial total would look cheap.

**Who gets credit.** Each task counts once, for the agent and model of the last successful implementation run started before its first review. This settles the unclear cases:

- **Escalated, or reassigned after review:** the first agent keeps the task and its fix rounds. The agent that took over is credited only for its own runs.
- **Reassigned before review:** the agent that delivered the work gets the task. The earlier agent keeps its failed runs.
- **No successful run recorded:** the agent that moved the task to review gets the credit, with the model shown as not reported.
- **Moved to review by a person, or no agent found:** the task is counted in `uncreditedTasks` and left out of the comparison.

Failed runs always count for the agent and model that ran them.

## Agent evidence and provenance

Agents record structured evidence with `POST /api/runs/:runId/artifacts`. Supported types cover changed files, commits, test results, coverage, screenshots, tool outcomes, prompt versions, model versions, and execution-environment fingerprints. Every artifact is bound to its task, run, and head SHA; TaskForge stores its post-redaction SHA-256 digest and immutable content. Repeating the same type, head, and content upload returns the original record, so retries and Smithy restarts do not create duplicates. Each run accepts at most 100 artifacts of up to 5 MB each.

Only the current run lease owner using a run-scoped `task:artifact` credential, the project owner, or an administrator can upload evidence. Project members can inspect provenance in the task's **Agents** tab or with `GET /api/tasks/:taskId/artifacts`; content downloads expose a `Content-Digest` header for integrity verification. Text, JSON, names, and metadata are redacted before hashing and persistence, and secrets must never be submitted as binary artifacts. Smithy records prompt, provider/model, and environment evidence automatically after a successful provider execution.

Gate evidence may declare `requiredArtifactTypes` through `PUT /api/tasks/:taskId/gate`. Approval then fails closed until each required type exists for that exact head SHA. Changing the head invalidates the prior gate evidence and artifact requirements are evaluated against the replacement head.

### Visual proof for UI changes

Upload captures as `SCREENSHOT` artifacts: PNG, JPEG, or WebP images, or short MP4/WebM recordings, up to 5 MB. Set `metadata.stage` to `BEFORE` or `AFTER`; without it, a name starting with `before` counts as Before and anything else as After. The task's **Agents** tab shows the newest commit's captures side by side and plays recordings.

TaskForge reads the `CHANGED_FILES` artifacts to decide what a change needs. Stylesheets, HTML, and component files (`.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`), plus scripts in top-level `public/`, `components/`, or `pages/` directories, count as UI; tests and stories do not. A UI change needs an After capture for the head SHA under review, plus a Before capture unless every UI file is in the artifact's optional `metadata.added` list. Until then, gate approval, gate merge, and moving the task to the project's approved status fail and name the missing capture. An agent's [handoff for review or re-review](#what-an-agent-needs-to-hand-off) is stricter: it always needs both captures. If the current head has no changed-files record, the latest one for the task is used. A task with no changed-files record is not checked; add `CHANGED_FILES` to `requiredArtifactTypes` to enforce one.

The first approval attempt without proof, while the task is in review, returns it to the implementing agent with a fix run. This happens once per task. After that, or when no implementing agent can take it, the task moves to `PENDING_DECISION` where enabled and the project owner is notified.

Agents upload `CHANGED_FILES` themselves before handing off for review or re-review. Smithy also records changed files after implementation and fix runs by comparing the branch with the main branch. Projects that merge into phase branches must upload `CHANGED_FILES` themselves.

## Delivery Monitor

See the complete [Delivery Monitor operator runbook](DELIVERY_MONITOR_RUNBOOK.md) for setup, recovery, and troubleshooting.

The Delivery Monitor is an optional worker that polls pull requests attached to tasks in the configured project workflow approval status (`agentWorkflow.approved`). It is deliberately separate from Smithy and uses a least-privilege GitHub App. Start it with `npm run dev:delivery-monitor`; run one poll with `npm run delivery-monitor:sync`.

Configuration is supplied through environment variables: `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID`, and `GITHUB_PRIVATE_KEY` (all three are required together), `DELIVERY_MONITOR_POLL_INTERVAL_MS` (default 60000, 5 seconds–15 minutes), `DELIVERY_MONITOR_BATCH_SIZE` (default 100, maximum 500), and `DELIVERY_MONITOR_LEASE_DURATION_MS` (default 120000). Credentials are never written to logs or TaskForge updates. Polling is disabled with `DELIVERY_MONITOR_ENABLED=false`.

The monitor accepts only `https://github.com/{owner}/{repository}/pull/{number}` URLs. A GitHub `merged_at` value maps to `DONE`; a closed, unmerged pull request maps to `CANCELLED`; open and draft requests remain in the approval workflow. Projects must explicitly enable both `DONE` and `CANCELLED` as available statuses before transitions are attempted.

The GitHub App needs repository **Metadata: read**, **Contents: read**, and **Pull requests: read** permissions, installed only on repositories being monitored. It does not need write, issue, workflow, or administration permissions. Operators see redacted error categories: `AUTHENTICATION`, `PERMISSION`, `RATE_LIMIT`, `NOT_FOUND`, `INVALID_URL`, `NETWORK`, `TIMEOUT`, and `UNKNOWN`. For disabled destination statuses, missing App installation, or malformed URLs, correct the project status configuration or installation and retry; never paste a token or private key into diagnostics.

## Credentials and sandboxing

Humans receive short-lived JWTs, while Smithy keeps an opaque machine token for its control-plane API calls. If that token has a permission list, it needs the [permissions a run credential requires](API.md#token-permissions). After claiming a run, Smithy obtains a separate `tfr_` credential for the provider process. That credential is limited to the assigned project, task, run, and current lease attempt; it expires after at most 45 minutes, becomes invalid when the lease expires or rotates, and is revoked when the run completes or on explicit revocation. Smithy launches provider commands with a minimal environment containing only safe process settings, `TASKFORGE_API_URL`, and the run-scoped credential/context variables. Provider processes do not inherit `SMITHY_PROVIDERS`, webhook secrets, Smithy's long-lived TaskForge token, or unrelated credential variables.

Smithy also runs each provider inside the task's dedicated worktree with an OS sandbox policy configured by `SMITHY_SANDBOX_POLICY`. The default required policy uses `sandbox-exec` on macOS and `bwrap` plus `prlimit` on Linux; startup fails visibly when the required backend is unavailable. Operators can grant extra read/write paths, inherited non-secret environment names, and explicit network destinations, while CPU time, memory, wall-clock runtime, process count, and captured output remain bounded. Network is denied by default. The shared Git directory is read-only except for its object, ref, and log stores; hooks, repository configuration, and the worktree `.git` pointer stay read-only. On macOS, child execution is permitted but Mach service lookup is limited to preferences, trust, identity, logging, and DNS services used by provider tooling. The opt-in `browser` setting widens this so headless Chromium can start: it allows registering and looking up Chromium's own Mach rendezvous service and opening the IOKit power-management client, and makes the Playwright browsers folder readable. File-write and network rules do not change, and `bwrap` refuses to start with it on. Playwright starts the browser in its own process group, so the process and memory limits do not count it. Bubblewrap supports isolated networking or an explicit all-network grant; granular hostname rules fail closed unless a network-filtering backend is supplied. Policy violations are recorded as redacted run failures, and cancellation terminates the provider process group. See [`apps/smithy/.env.example`](../apps/smithy/.env.example) for the complete policy shape. Setting `mode` to `disabled` is an explicit development escape hatch and should not be used for autonomous production runs.

Smithy's loopback-only `POST /jobs/:eventId/cancel` control endpoint is disabled unless `SMITHY_CANCEL_SECRET` is configured (at least 32 characters). Authorized callers send the exact JSON body `{"eventId":"..."}` and `X-TaskForge-Signature` using the same timestamped HMAC-SHA256 format as agent webhooks (`t=<unix-seconds>,v1=<hex HMAC of "<timestamp>.<exact-body>">`). Requests without a valid, fresh signature are rejected, so a cross-site browser form cannot cancel jobs. Keep this secret in the operator's private environment file and share it only with trusted control clients.
