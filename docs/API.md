# TaskForge API

Interactive documentation is served at `http://127.0.0.1:4000/docs/` while the API runs.

## API overview

All application endpoints are under `/api`. Send a human JWT, agent token, or read-only integration token as `Authorization: Bearer <credential>`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/login` | Exchange human credentials for a JWT |
| `GET` | `/api/auth/me` | Resolve the current identity |
| `POST` | `/api/auth/password` | Change your own password; ends your other sessions and returns a new JWT |
| `POST` | `/api/auth/links/check` | Read what an invite or reset link is for |
| `POST` | `/api/auth/links/accept` | Set a password with an invite or reset link and sign in |
| `POST` | `/api/people/invites` | Create a single-use invite link (admin) |
| `POST` | `/api/people/:id/reset-link` | Create a single-use password reset link (admin) |
| `GET` | `/api/people/links` | List unused links, without their secrets (admin) |
| `DELETE` | `/api/people/links/:id` | Revoke an unused link (admin) |
| `POST` | `/api/people/:id/deactivate` | End a person's access and keep their history (admin) |
| `POST` | `/api/people/:id/reactivate` | Let a deactivated person sign in again (admin) |
| `GET/POST` | `/api/projects` | List or create projects |
| `GET/PATCH/DELETE` | `/api/projects/:id` | Read, update, or owner/admin-delete a project |
| `POST` | `/api/projects/:id/members` | Add a person, agent, or integration (owner/admin only). Returns `204`, or `409` if they are already a member |
| `DELETE` | `/api/projects/:id/members/:userId` | Remove a member and unassign their tasks (owner/admin only) |
| `GET/POST` | `/api/projects/:id/tasks` | List or create project tasks |
| `POST` | `/api/projects/:id/tasks/claim` | Atomically claim the next unassigned task whose dependencies satisfy the project policy |
| `GET/POST` | `/api/projects/:id/phases` | List or create project phases |
| `PATCH/DELETE` | `/api/phases/:id` | Start, edit, or delete a phase. Only the project owner or an administrator can start one, or delete the active one, which starts another; agents get `403`. Send `afterPhaseId` with `isActive: true` to get `409` if that phase is no longer the active, finished one |
| `GET/PATCH/DELETE` | `/api/tasks/:id` | Read, update, or delete a task |
| `GET/POST` | `/api/tasks/:id/updates` | Read or post task notes and progress updates |
| `GET/POST` | `/api/tasks/:id/runs` | List or create autonomous agent runs |
| `POST` | `/api/runs/:id/claim` | Claim a run lease |
| `POST/DELETE` | `/api/runs/:id/credential` | Issue or revoke the current lease's task-scoped credential |
| `POST` | `/api/runs/:id/heartbeat` | Renew a run lease |
| `GET/PUT` | `/api/runs/:id/handoff` | Read or save a run's branch and pull request; `PUBLISHED` also [fills them in on the task](#agent-review-handoff) |
| `POST` | `/api/runs/:id/artifacts` | Record evidence such as changed files and screenshots |
| `POST` | `/api/runs/:id/defer` | Report a provider usage or rate limit; the run [waits or moves](#run-attempts) instead of failing |
| `POST` | `/api/runs/:id/complete` | Complete, fail, or cancel a run |
| `POST` | `/api/runs/:id/interventions` | Pause, resume, cancel, retry, reassign, answer, or take over a run; see [run attempts](#run-attempts) |
| `GET` | `/api/projects/:projectId/management/status` | [One Above All](ONE_ABOVE_ALL.md) state, last contact, and tasks waiting for a decision |
| `GET` | `/api/projects/:projectId/management` | The tasks and agents the service decides on; reading it as the manager counts as contact |
| `POST` | `/api/tasks/:id/management` | Hand over, retry, hold, or request more runs (project's manager agent only); returns `409` if the task changed |
| `DELETE` | `/api/tasks/:id/management/hold` | Let the service continue a stopped task (project owner or admin, people only) |
| `POST` | `/api/tasks/:id/management/run-limit` | Allow 1 to 10 more agent runs, or stop (project owner or admin, people only) |
| `GET` | `/api/projects/:projectId/agent-performance` | [Compare agents and models](AGENT_DELIVERY.md#agent-performance) on approval, fixes, failures, time, and cost |
| `GET` | `/api/users` | List people, agents, and integrations |
| `POST` | `/api/users/agents` | Create an agent identity (admin) |
| `POST` | `/api/users/integrations` | Create a read-only integration identity (admin) |
| `POST/GET` | `/api/users/:id/tokens` | Issue or list token metadata |
| `DELETE` | `/api/users/tokens/:id` | Revoke a token |
| `GET` | `/api/inbox` | List everything waiting on the current user. `PHASE_COMPLETE` items describe a `phase` and have no task; its `totalTokens` and `costMicros` are `null` when no run reported them |
| `GET/PATCH` | `/api/alerts` | Read your alert settings, or turn alerts on or off |
| `POST/DELETE` | `/api/alerts/link` | Start connecting a Telegram chat, or disconnect it. Pressing Start in Telegram finishes connecting; `GET /api/alerts` then shows it |
| `POST` | `/api/alerts/test` | Send yourself a test alert |
| `GET/PUT/DELETE` | `/api/alerts/channel` | Read, set up, or remove the Telegram bot (admin); the token is never returned |
| `GET` | `/api/alerts/deliveries` | List recent alerts and failures (admin) |
| `GET` | `/api/backup/schedule` | Read the daily backup schedule, last backup, and last error (admin) |
| `GET` | `/api/notifications` | List notifications and unread count |
| `PATCH` | `/api/notifications/:id/read` | Mark one notification as read |
| `POST` | `/api/notifications/read-all` | Mark every notification as read |
| `GET` | `/api/search?q=...` | Search accessible tasks across projects |
| `GET` | `/api/context?project=TF&task=TF-4` | Resolve a shared project/task link without UUIDs |

Agents that support MCP can use typed tools instead of calling these endpoints directly. See the [MCP server](MCP.md).

## Agent review handoff

`PUT /api/runs/:id/handoff` with `status: "PUBLISHED"` copies `branch`, `pullRequestUrl`, `pullRequestTitle`, and `pullRequestState` to the task in the same transaction. A token with a permission list needs `task:update:branch` as well as `task:run` for this; other handoff statuses need only `task:run`. A `PUBLISHED` handoff needs a pull request title unless the task already shows one for the same pull request.

When an agent token or run credential then sends `PATCH /api/tasks/:id` with the project's handoff status (`READY_FOR_REVIEW` by default) or re-review status (`RE_REVIEW` by default), TaskForge returns `400` and names what is missing unless the agent has its own running `IMPLEMENTATION` or `FIX` run on the task, and that run has:

- a `PUBLISHED` handoff whose branch and pull request the task still shows
- a `CHANGED_FILES` artifact for the handoff's head SHA
- `SCREENSHOT` artifacts with `metadata.stage` `BEFORE` and `AFTER` for that head SHA, if the changed files include UI files such as `apps/web/**`

A run credential is always checked against its own run, and a different `runId` in the request returns `400`. With an ordinary agent token, `runId` selects the run to check. It is required when the agent has more than one running `IMPLEMENTATION` or `FIX` run on the task.

People are not restricted. See [what an agent needs to hand off](AGENT_DELIVERY.md#what-an-agent-needs-to-hand-off) for the details.

## Findings sent back for a fix

A `P0`, `P1`, or `P2` finding blocks gate approval and merging until it is accepted or rejected, including while it is marked `FIX_NEEDED`. Once the fix is published and re-reviewed, accept it with `POST /api/findings/:findingId/disposition`:

```json
{ "disposition": "ACCEPTED", "reason": "Regression test passes on the new commit", "headSha": "<re-reviewed commit>" }
```

`headSha` must be the latest commit published by a `PUBLISHED` handoff from an implementation or fix run, and that handoff must be newer than the `FIX_NEEDED` decision. These can accept the fix:

- **People:** the project owner, an administrator, or the finding's author.
- **Agents:** only during their own running `REVIEW` or `RE_REVIEW` run that was created after the fix was published. The project's reviewer list applies. When the project requires independent review, an agent that published a fix since the finding was sent back is refused.

A `FIX_NEEDED` finding cannot change to anything else. The `task.finding_disposed` activity entry records the previous decision and reason, the commit, and the fix and review runs. Accepting a fix does not approve the commit or authorize its merge.

## Acceptance criteria

Task creation and MCP `create_task` accept `acceptanceCriteria`, an optional ordered array of up to 50 requirements of up to 500 characters each. Free-text `definitionOfDone` stays independent. Task responses and context packs expose `criteria` with one-based numbers, text, proof and review. A human can replace the list with a task PATCH. Changed or renumbered entries need fresh proof. Planning runs can propose `acceptanceCriteria` on the source task or individual plan items for human approval. Approval appends new, distinct requirements to the source task and preserves existing numbers, proof and reviews. An empty proposal leaves the list unchanged. Approval fails if the combined list would exceed 50 criteria.

Send one operation per `PATCH /tasks/:id` or MCP `update_task` call. Use the published implementation or fix commit, or the current gate commit. For example, after publishing a handoff, submit proof before requesting review.

```json
{"criterionProof":{"number":1,"headSha":"abcdef1234567","type":"TEST","value":"npm test"}}
```

A proof value can be a test command, a task artifact ID for this commit (`ARTIFACT`), a `NOTE`, or a reason verification was skipped (`NOT_VERIFIED`). Each criterion needs a value before review or re-review. Replacing proof clears that decision. Changing the head invalidates earlier proof and decisions.

```json
{"criterionReview":{"number":1,"headSha":"abcdef1234567","decision":"REJECTED","comment":"The export loses empty rows."}}
```

A human reviewer, an eligible review run or an agent with `task:gate:approve` can record a decision. A rejection creates a P2 finding. Every criterion must be `ACCEPTED` for the current head before task or gate approval. Existing finding resolution rules still apply.

## Optional planning

- **Optional planning** — Project owners and administrators can POST `{"kind":"PLAN","agentId":"<uuid>"}` to `/tasks/:taskId/runs`. The project agent needs a signed runner webhook. A concurrent planning start returns 409. This leaves status, assignment and delivery cycle count unchanged. GET the same route for progress and `lastError`.
- Smithy mounts the repository read-only and gives the provider a disposable home and temporary directory. Configure `networkAllow` and either provider API keys in `environmentAllow` or saved logins in `readPaths`. Smithy stages only Claude account and onboarding metadata and uses the access token from an allowed credentials file or macOS Keychain. Claude planning uses `--strict-mcp-config`. Codex planning uses `--disable apps --disable plugins` to block access to connected services such as GitHub. For API-key authentication with `codex exec`, set `CODEX_API_KEY` in the runner environment and include it in `environmentAllow`. Smithy reads `auth.json` from the runner’s `CODEX_HOME` (default `~/.codex`). Allow that file or its directory in `readPaths` or `writePaths`. Each plan gets a mode-0700 home under `SMITHY_PLANNING_ROOT` (default `~/.smithy/planning`). Use a private, runner-owned directory outside system temp and the target repository. Smithy sets `TMPDIR`, `TMP`, `TEMP` and `CLAUDE_CODE_TMPDIR` to `<home>/tmp` so `<home>/.codex` stays outside the temporary directory. The home is the only writable directory. Smithy removes it after success or failure. Smithy withholds refresh tokens. Codex access tokens with a future `exp` remain usable regardless of `last_refresh` age. Only tokens without `exp` require a refresh within eight days. Renew expired logins outside planning. Cursor planning requires `CURSOR_API_KEY` in the runner environment and in `environmentAllow`. Saved Cursor logins are unsupported. Planning retains permitted runtime paths under `/opt`, `/Applications`, `~/.local/bin` and `~/.local/share/claude`. It drops shared write paths and Git, GitHub and SSH variables. Keep credentials out of repository files and grant only model credentials. Configure the provider to print one JSON object with `summary`, optional `risks`, `acceptanceEvidence` and optional `items`. Smithy submits it to `/tasks/:taskId/plans` with the leased run ID, an idempotency key and `requiresApproval: true`. Missing submissions fail the run.
- Approving a written plan records the decision without starting work. Only supplied items create dependent subtasks. Later implementation and fix context packs include `approvedPlan`.

## Run attempts

A run has a limit on attempts, `maxAttempts` (3 unless set when the run is created). Every claim adds one to `attemptCount`, and a claim is refused once `attemptCount` reaches `maxAttempts`.

- **Questions** do not use up the limit. `REQUEST_INPUT` stops the current attempt, and `ANSWER` raises `maxAttempts` by one to make room for the claim that continues the run. This also works when the run is already at its limit. The `agent_run.intervention` activity entry records `grantedAttempts: 1`.
- **Failures** do. `RETRY` grants nothing and is refused at the limit.
- **`RESUME` and `REASSIGN`** grant nothing either, so the claim that follows uses an attempt.
- **Provider limits** do not. The lease owner reports one with `POST /runs/:id/defer` and `{ controlVersion, reason, retryAt? }`, where `retryAt` is the provider's reset time. The interrupted attempt is given back, and the response is the run in its new state: `PENDING` with `retryAt` while it waits, `PENDING` with a new `assignedAgentId` and `movedFromAgentId` after a move, `SUCCEEDED` if the work was already handed over, or `FAILED` after 8 waits. Claiming a waiting run returns `409`. `RESUME` tries a waiting run right away. See [automatic recovery](AGENT_DELIVERY.md#automatic-recovery).

Interventions need an `Idempotency-Key` header. Repeating an `ANSWER` with the same key returns `"duplicate": true` and does not grant another attempt.

## GitHub issue intake

Set `ISSUE_INTAKE_CONFIG` on the API server to a JSON object like the following. Replace the project UUID and repository with your own.

```json
{"projectId":"11111111-1111-4111-8111-111111111111","repository":"example/reports","label":"ready for triage","status":"REFINING","comments":false}
```

Supply `ISSUE_INTAKE_GITHUB_TOKEN` separately through your secret manager. Grant access to the selected repository with Issues read and Metadata read for collaborator permissions. Keep Delivery Monitor credentials separate. Enable `comments` only with Issues write permission and permission to share the task key, status and GitHub pull request link with issue readers.

Schedule an authenticated `POST /api/projects/:projectId/issue-imports` with an empty body from a human administrator account. A scoped token needs `task:create`. Each call polls once and returns the number of new tasks in `imported`. The server configuration binds one project to one repository and label. Callers cannot override those settings.

The latest application of the label must come from someone who currently has write access. The poll skips closed issues and pull requests. Imported tasks have the `external` tag and no phase or assignee. Choose an enabled `REFINING` (default) or `BACKLOG` outside the agent workflow. Agents cannot change the status, phase, or assignee of an import in either intake status. After review, a person can move the report to TODO to allow claims or add a BACKLOG report to the active phase for One Above All to dispatch. Later polls preserve task edits and deletions. With comments enabled, polls update one comment while the issue remains eligible. Comment errors do not interrupt intake. The optional response field `commentFailures` lists affected issue numbers. A 404 on an existing comment permanently stops updates for that issue. If the first write has an unknown outcome, automatic reposting stops to prevent a duplicate.

## Token permissions

An agent or personal token can carry a permission list. Set it with `permissions` when issuing the token:

```bash
curl -sS -X POST "$TASKFORGE_URL/api/users/$AGENT_ID/tokens" \
  -H "Authorization: Bearer $ADMIN_JWT" -H 'Content-Type: application/json' \
  -d '{"name":"Status bot","expiresInDays":90,"permissions":["task:read","task:update:status","task:update:notes"]}'
```

- **Without a list** (`null` or left out), the token can do everything its owner can. Tokens issued in **Settings** work this way.
- **With a list**, every write needs the permission below. Project membership and role still apply. Anything else returns `403`, usually naming the missing permission.
- **Reading** needs no permission, so a token with only `task:read` is read-only.

| Permission | Write endpoints it allows (under `/api`) |
| --- | --- |
| `task:read` | None |
| `task:create` | `POST /projects/:projectId/tasks`, `POST /projects/:projectId/issue-imports` (human administrator only) |
| `task:claim` | `POST /projects/:projectId/tasks/claim` |
| `task:delete` | `DELETE /tasks/:id` |
| `task:update:status` | `PATCH /tasks/:id` for the status |
| `task:update:branch` | `PATCH /tasks/:id` for the branch and pull request; also needed, with `task:run`, to save a `PUBLISHED` handoff |
| `task:update:meta` | `PATCH /tasks/:id` for every other field, `POST /tasks/:id/dependencies`, `POST /tasks/:id/route` |
| `task:update:notes` | `POST /tasks/:id/updates`, `POST /tasks/:id/agent-logs` |
| `task:attachment` | `POST /tasks/:id/attachments`, `DELETE /attachments/:id` |
| `task:finding` | `POST /tasks/:taskId/findings`, `POST /findings/:findingId/disposition` |
| `task:plan` | `POST /tasks/:taskId/plans`. A plan that needs no approval creates its tasks right away. |
| `task:gate:evidence` | `PUT /tasks/:taskId/gate` |
| `task:gate:approve` | `POST /tasks/:taskId/gate/approve` |
| `task:delivery:confirm` | Delivery Monitor only. Confirm an external merge with the existing PR URL by setting `pullRequestState` to `MERGED` and status to `DONE` together. Also requires branch and status update scopes. |
| `task:gate:execute` | `POST /tasks/:taskId/gate/lease`, `POST /tasks/:taskId/gate/execute`, `POST /tasks/:taskId/gate/result` (dedicated merge worker only) |
| `task:run` | `POST /tasks/:taskId/runs`, `POST /tasks/:taskId/runs/force-cycle`, `POST /runs/:id/claim`, `POST /runs/:id/heartbeat`, `PUT /runs/:id/model`, `POST /runs/:id/defer`, `POST /runs/:id/complete`, `POST /runs/:id/interventions`, `POST /runs/:id/context-pack/refresh`, `PUT /runs/:id/handoff`, `POST /runs/:id/handoff/validate`, `POST /runs/:id/usage`, `DELETE /runs/:id/credential` |
| `task:artifact` | `POST /runs/:id/artifacts` |
| `task:orchestrate` | `POST /tasks/:id/management`, only for the manager agent chosen in the project's One Above All settings |
| `project:manage` | `POST /projects`, `PATCH /projects/order`, `PATCH /projects/:id`, `DELETE /projects/:id`, `POST /projects/:id/agent-workflow/enable`, `POST /projects/:id/archive`, `POST /projects/:id/restore`, `POST /projects/:id/members`, `DELETE /projects/:id/members/:userId`, `PUT /projects/:projectId/agent-budgets/:scope/:scopeId`, `DELETE /projects/:projectId/agent-budgets/:scope/:scopeId` |
| `phase:manage` | `POST /projects/:projectId/phases`, `PATCH /phases/:id`, `DELETE /phases/:id`, `POST /projects/:projectId/phases/:id/branch`, `POST /projects/:projectId/phases/:id/merge-to-main` |
| `automation:manage` | `POST /projects/:projectId/automations`, `POST /projects/:projectId/automations/copy`, `PATCH /automations/:id`, `DELETE /automations/:id` |
| `notification:manage` | `PATCH /notifications/:id/read`, `POST /notifications/read-all` |

`POST /runs/:id/credential` needs everything the run credential can do: `task:run`, `task:finding`, `task:read`, `task:update:status`, `task:update:notes`, `task:update:branch`, `task:plan`, and `task:artifact`. A token for Smithy needs the same list, or no list. Run credentials themselves keep their [own limits](AGENT_DELIVERY.md#credentials-and-sandboxing).

**No permission allows these.** They need a signed-in person or a token without a list, so a limited token cannot give itself more access or approve its own work:

- **Planning runs** — `POST /tasks/:taskId/runs` with `kind: "PLAN"`
- **Approvals:** `POST /tasks/:taskId/plans/:planId/decision`, `POST /tasks/:taskId/gate/merge`, `DELETE /tasks/:id/management/hold`, `POST /tasks/:id/management/run-limit`
- **Accounts and tokens:** `POST /auth/password`, `PATCH /users/me`, `POST /users/:id/avatar`, `DELETE /users/:id/avatar`, `POST /users/agents`, `POST /users/integrations`, `PATCH /users/:id/capabilities`, `DELETE /users/:id`, `POST /users/:id/tokens`, `POST /users/:id/tokens/:tokenId/reveal`, `DELETE /users/tokens/:id`
- **People:** `POST /people/invites`, `POST /people/:id/reset-link`, `DELETE /people/links/:id`, `POST /people/:id/deactivate`, `POST /people/:id/reactivate`
- **Webhooks:** `PATCH /users/:id/webhook`, `POST /users/:id/webhook-secret/rotate`, `DELETE /users/webhook-deliveries/retention`, `POST /users/webhook-deliveries/:deliveryId/retry`
- **Alerts:** `PATCH /alerts`, `POST /alerts/link`, `DELETE /alerts/link`, `POST /alerts/test`, `PUT /alerts/channel`, `DELETE /alerts/channel`
- **Backups:** `POST /backup/restore`

The list lives in `apps/api/src/lib/token-access.ts`. A new write endpoint is refused for limited tokens until it is added there.

### Upgrading tokens issued before 0.1.44

Earlier versions checked permissions only for some task, plan, gate, and artifact actions. A limited token could still change projects, phases, runs, findings, attachments, and more. From 0.1.44 those writes return `403` as soon as you upgrade. Existing tokens are not given the new permissions, because that would keep the gap open.

Tokens without a list, signed-in people, integrations, and run credentials are not affected. If you only issued tokens in **Settings**, there is nothing to do. Check tokens for review and CI agents first: agents can use `task:gate:approve` and `task:gate:evidence` only with a list, so those tokens always have one. If such an agent also claims runs, it now needs `task:run` too.

Before you upgrade, list the active tokens that have one, using an administrator's JWT:

```bash
curl -sS "$TASKFORGE_URL/api/users" -H "Authorization: Bearer $ADMIN_JWT" \
  | jq -r '.users[] | select(.kind != "INTEGRATION") | [.id, .name] | @tsv' \
  | while IFS=$'\t' read -r id name; do
      curl -sS "$TASKFORGE_URL/api/users/$id/tokens" -H "Authorization: Bearer $ADMIN_JWT" \
        | jq -r --arg name "$name" '.tokens[] | select(.permissions != null and .revokedAt == null) | "\($name): \(.name) (\(.id)) \(.permissions | join(", "))"'
    done
```

A token's permissions cannot be edited, so replace each token that needs more:

1. Upgrade. Earlier versions reject the new permission names.
2. Issue a new token with the old permissions plus the ones it needs from the table.
3. Put the new token in the agent's environment and check that it works.
4. Revoke the old one with `DELETE /api/users/tokens/:id`.

## Read-only integrations

Use an integration to let another service read TaskForge without being able to change it. An administrator creates it in **Settings > Integrations**, issues a token, and adds it to each project it should see. It has no access to any other project, and copying a project does not copy its integrations.

An integration token works only on these endpoints. Everything else, including every write, returns `403`:

- `GET /api/auth/me`
- `GET /api/projects` and `GET /api/projects/:id`
- `GET /api/projects/:id/phases`, `/tasks`, and `/tags`
- `GET /api/tasks/:id`
- `GET /api/tasks/:id/updates`
- `GET /api/context`

Responses to integrations leave out emails, webhook settings, local repository paths, attachments, agent logs, and workflow policies. Integrations cannot be assigned tasks. Both the endpoints and the fields are allow-lists in `apps/api/src/lib/integration-access.ts`, so anything new stays hidden until it is added there.

Task updates are free text written by people and agents. An integration, including one with a token issued earlier, can read every update in the projects it was added to. Read them from `GET /api/tasks/:id/updates`, which is paginated; they are not included in the task or context responses.

### Protected paths and change limits

Owners can set optional fields in `reviewPolicy` on `PATCH /projects/:id`. Leave them out for the existing review process. **Run the Merge Worker before enabling any rule.** Open PRs otherwise wait for verified GitHub evidence, even when no file matches.

- Each of up to 50 `protectedPaths` entries takes a repository-relative `pattern` and one or more of `additionalReviewers` (1–9), `reviewerAgentId` (agent UUID) and `requireHuman: true`. Matching ignores case. A star stays within one component and a whole `**` component spans zero or more directories. For example, `{"pattern":"**/*auth*","requireHuman":true}` covers `src/AuthService.ts`. All named reviewers must approve. Add the largest matching increment to the usual reviewer count.
- Positive integer `maxChangedFiles` and `maxChangedLines` caps block changes above either limit. Lines count additions plus deletions.
- The dedicated worker sends `diff` with `PUT /tasks/:taskId/gate` alongside head, PR, base and checks. For example, `{"paths":["src/AuthService.ts"],"files":1,"lines":24}`. Paths include prior names on renames. Agent uploads cannot substitute for this evidence.
- `GET /tasks/:taskId/gate` returns `requiresDiff: true` for enabled policies. When a gate exists, `gate.risk` reports `matched` paths, `required` agent count, `named` IDs, `humanPending` and an optional `blocked` reason.

The approved workflow status records a review verdict. Check the gate for final approval. First, when required, a human owner or administrator posts `{ headSha }` to `POST /tasks/:taskId/gate/approve`. Eligible agents then sign off at the same endpoint. Smithy sends `deferUntilHuman: true` so an earlier verdict can wait without counting until the person approves. Changed evidence resets pending verdicts. Merge authorization remains separate. Open PRs need full approval for DONE. People can close manual or already merged work. Agents cannot unlink a PR to skip review.

### Merge delivery

The optional [Merge Worker](../apps/merge-worker/README.md) records GitHub CI evidence automatically, including `pullRequestUrl` and `baseRef`. Human owners/admins authorize a specific head through `POST /tasks/:taskId/gate/merge`; this does not mark the pull request merged. `mergedHeadSha/ById/At` retain their legacy authorization meaning. `delivery` records PR/base binding, WAITING/FAILED/MERGED execution status, a fixed error category, and `confirmedAt`.

`POST /tasks/:taskId/gate/lease` takes `{ headSha, pullRequestUrl, baseRef, holder, release }` with a unique holder UUID per attempt. The dedicated worker must acquire the repository and target lease (`acquired: true`) before final validation and release it after the GitHub write. Leases expire after four minutes. Gate evidence accepts worker-only queue position and reason, a pending update target, native queue submission intent (`submitted`), the check wait start (`checksSince` in Unix milliseconds), and verified target-only update attestations. See [Merge Worker approval policy](../apps/merge-worker/README.md#target-queues-and-approval-policy).

`POST /tasks/:taskId/gate/execute` accepts `{ headSha, pullRequestUrl, baseRef }` and revalidates authorization, review policy, findings, artifacts, and passing checks. `POST /tasks/:taskId/gate/result` accepts that binding plus `status: FAILED | MERGED`, with optional `error: GITHUB_ERROR | HEAD_CHANGED | POLICY_BLOCKED | CHECKS_NOT_PASSING`. Both require an AGENT token explicitly scoped with `task:gate:execute`. Only a trusted worker's confirmed GitHub result changes PR state to MERGED. Failed execution is retryable through human merge authorization in the task UI. Moving a task to CANCELLED revokes a pending authorization; `gate/merge` and `gate/execute` return a validation error while the task is cancelled, and new evidence does not reopen it.

`PUT /tasks/:taskId/gate` also accepts `mergeConflict: true | false`; leave it out while GitHub has not decided. With `pullRequestUrl`, failed required checks or a conflict can start an [automatic repair](AGENT_DELIVERY.md#automatic-recovery). The gate's `repair` field shows `mergeConflict`, the repairs in a row under `attempts.CHECKS` and `attempts.CONFLICT`, and `latest`: `STARTED` with the repair's `runId` (until the repair is due, that run is `PENDING` with `retryAt`), or `STOPPED` with the reason a person is needed.

### Required runner verification

Set `TASKFORGE_VERIFICATION` on the API to a JSON object keyed by immutable project ID.
For example, `{"<project-id>":["npm run typecheck","npm test"]}` requires both commands.
Omit a project to disable verification. Restart all API instances with the same settings.
Use credential-free commands and pin the actual checks in trusted tools if project scripts
could be modified by the branch. Smithy parses each command as an executable and arguments.

The runner needs artifact access and a configured origin with a local tracking ref for
the target branch. On publication it checks the remote SHA, creates a detached worktree,
and runs the commands with networking disabled and a private home. Compatible
`SMITHY_WORKTREE_SETUP.copyIgnored` dependencies and setup library read grants apply.
Include any required offline installation in the verification commands.

Poll `GET /api/runs/:id/artifacts` before handoff. Only a `TOOL_OUTCOME` with the
server-added `metadata.runnerPolicy` for the current commands and published SHA counts.
The summary reports failed command numbers and heuristic warnings about weakened tests
or rules. Command output is discarded. Failures enter the existing checks repair flow
when the run completes. Changing commands or publishing a new SHA requires fresh proof.
