# Merge Worker

This optional component connects GitHub CI to TaskForge's approval gate and executes human-authorized merges. Start it separately from the API, Smithy and Delivery Monitor. It does not execute providers or access the TaskForge database.

## Permission decision (TAS-134)

Use a **separate GitHub App installation**, restricted to repositories this worker should merge. Grant these repository permissions:

- Contents: write (GitHub's merge endpoint requires this).
- Pull requests: read.
- Checks: read.
- Commit statuses: read.
- Administration: read (to discover classic branch protection's required checks).
- Metadata: read (to discover active repository and organization rulesets).

Delivery Monitor retains its existing read-only credentials and permissions. Never reuse its token or give the Merge Worker a branch-protection/ruleset bypass. Enforce required checks on the target in GitHub, with no bypass for the worker App. GitHub must enforce checks at the instant of the merge, including if CI is rerun after our last poll. The worker reads both classic required checks and active rulesets, including required App identities. At least one required check is mandatory; missing checks, permissions, or inaccessible rules fail closed. Merge queues or other branch restrictions may reject direct merges; the UI reports failure until the repository policy permits this delivery mode.

Create a separate TaskForge **agent** identity with project membership and an explicitly scoped token containing `task:read`, `task:gate:evidence` and `task:gate:execute`. This token cannot approve a review or authorize a merge. Execution and result endpoints require this dedicated capability even for administrators. The worker is trusted to report GitHub evidence and confirmed results, just as Delivery Monitor is trusted to report observed PR state. Keep its credentials outside repository files and provider subprocess environments.

Reviewer Smithy credentials additionally need `task:gate:approve`. After a review explicitly sets the canonical task to the project's approved status, Smithy records approval only if its verified published handoff, checked-out commit, and gate head all match. Existing independent-review, reviewer allow-list, quorum, artifacts, findings, and visual-proof checks still apply. A finding sent back for a fix keeps blocking until a re-review [accepts the published fix](../../docs/API.md#findings-sent-back-for-a-fix). CI must pass for agent approval. If evidence is not ready, Smithy logs the blocked sign-off; retry the review after checks pass. Implementation subprocess run credentials do not gain approval or execution permissions.

## Protected paths and limits

Keep this worker running for every project with `reviewPolicy.protectedPaths`, `maxChangedFiles` or `maxChangedLines`. Without it even unrelated open PRs wait for a verified diff. When `GET /tasks/:taskId/gate` returns `requiresDiff`, the worker includes GitHub `diff` data (paths, file count and lines added plus deleted) in `PUT /tasks/:taskId/gate`. Inspect `gate.risk` for matched files, limits and pending approvals.

For human-protected files an owner or administrator approves the head first through `POST /tasks/:taskId/gate/approve`. Agent approvals count next, including any Smithy verdicts deferred until this step. Named reviewers and the full quorum must sign off before separate human merge authorization. See [policy fields and approval order](../../docs/API.md#protected-paths-and-change-limits).

## Configuration

Supply via a secret manager or the process environment:

```
TASKFORGE_API_URL=https://your-taskforge.example
TASKFORGE_PROJECT_ID=<project UUID>
MERGE_WORKER_TASKFORGE_TOKEN=<dedicated scoped agent token>
MERGE_WORKER_GITHUB_APP_ID=<dedicated app ID>
MERGE_WORKER_GITHUB_INSTALLATION_ID=<installation ID>
MERGE_WORKER_GITHUB_PRIVATE_KEY_FILE=<path to protected PEM file outside the repository>
MERGE_WORKER_POLL_INTERVAL_MS=30000
```

The worker issues installation tokens and refreshes them five minutes before expiration. For development, `MERGE_WORKER_GITHUB_TOKEN` can replace the three App settings with a separately provisioned fine-grained token having the permissions above. Configure any Cloudflare Access gateway to permit this service identity before deployment.

Run `npm ci`, then `npm run dev:merge-worker` for continuous polling, or `npm run merge-worker:sync` for one sweep. The production entrypoint after `npm run build` is `node apps/merge-worker/dist/index.js`. Provision and supervise this process explicitly; installing TaskForge does not start a write-capable component. Squash merging must be enabled on the repository.

## Behavior and recovery

The worker pages through project tasks with live pull requests, including tasks still in review but not cancelled ones. On each sweep it reads the PR head and target, discovers required checks and records PASS/FAIL/PENDING evidence automatically. Missing contexts remain pending. Evidence is bound to the PR URL, head SHA and base branch. A changed head, PR, task branch or target clears approvals and authorization. The task's Merge approval panel shows CI, review quorum, authorization, failure and GitHub confirmation. Only a human owner or admin can authorize or retry; authorization may wait for rerun checks after agent approval.

Failed required checks and merge conflicts are sent back to the implementing agent [a limited number of times](../../docs/AGENT_DELIVERY.md#automatic-recovery). The worker only reports them; TaskForge decides and starts the run. A conflict is reported once GitHub has worked it out, and a conflicting commit is never merged.

Before merging, the worker rereads the GitHub PR. Then, as the last step before submitting the authorized SHA to GitHub's merge endpoint, it revalidates task status, authorization, the authorizer's current role, current review policy, findings, artifacts and checks through TaskForge. GitHub atomically rejects a changed SHA. API polling cannot atomically bind a target branch against a concurrent GitHub retarget operation; restrict PR retargeting operationally and enforce protections on every permitted target. An observed target change always requires fresh review and authorization.

A successful response with `merged: true` (or a later GitHub observation that the authorized PR/head merged) is required before TaskForge's PR state becomes MERGED. Authorization alone never changes the PR state. Lost callbacks recover on the next sweep, including after restart. GitHub or policy errors are recorded with fixed categories, without upstream response bodies or credentials. A failed execution stops automatic merge attempts until an owner/admin selects Retry merge. CI synchronization continues meanwhile. A failure to read the pull request, its checks or its rules after authorization, such as expired credentials or a GitHub outage, is recorded the same way. Before an authorization exists, those failures appear only in process logs and leave the UI waiting for evidence.

Cancelling a task revokes its pending authorization and stops the merge, even if required checks pass later or the worker is already reading the pull request. New commits do not reopen a cancelled task. After reopening it, an owner or admin must authorize again. If the merge request was already on its way to GitHub when the task was cancelled and GitHub accepts it, the worker still records it as MERGED. No task is marked Done automatically.

API additions:

- `PUT /api/tasks/:taskId/gate` accepts `pullRequestUrl`, `baseRef` and an optional `mergeConflict` together with CI evidence.
- `POST /api/tasks/:taskId/gate/execute` revalidates an authorized `{ headSha, pullRequestUrl, baseRef }` for the worker.
- `POST /api/tasks/:taskId/gate/result` accepts the same binding plus `status: FAILED | MERGED` and an optional fixed error category.
- `POST /api/tasks/:taskId/gate/merge` remains human authorization; existing `mergedHeadSha/ById/At` fields denote authorization for compatibility. `delivery.status` and `delivery.confirmedAt` denote actual execution.

GitHub references: [Merge a pull request](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request), [Get status checks protection](https://docs.github.com/en/rest/branches/branch-protection#get-status-checks-protection), [Get rules for a branch](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch).

### Review feedback

The worker reads change requests across PR head changes using the GitHub reviews and collaborator permission endpoints and GraphQL review threads. Give the installation read access to pull requests and repository metadata. Human reviewers need write access. Bots are ignored by default. On the worker for this project, set `MERGE_WORKER_ALLOW_BOT_REVIEWS=example-app[bot],second-app[bot]` to trust those exact GitHub App bots without collaborator permission. The legacy value `true` still requires write permission.

Each author's change requests since their last approval or dismissal supply summaries and unresolved, current line and file comments. Once TaskForge confirms every reported finding is handled, a surviving summary allows normal merge validation. GitHub branch protections still apply. The worker sends these as gate feedback. TaskForge records each source ID once per task and PR, schedules one delayed review repair for the batch and escalates further requests to a person. A new commit requires fresh approval.

When a person owns the task or there is no implementing agent, TaskForge posts a redacted task note for each new request. Resolve the thread or ask the reviewer to approve or dismiss the request. The next successful review poll accepts open manual findings that have disappeared from that PR. Checks-only reports leave them open. Agent fixes still require normal re-review.
