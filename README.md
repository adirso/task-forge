# TaskForge

TaskForge is a local-first project and task manager for teams made of people and software agents. It combines a workflow board with a structured list, backed by a typed HTTP API.

Contributor and agent workflow conventions are documented in [AGENTS.md](AGENTS.md) and [CLAUDE.md](CLAUDE.md).

## What is included

- Human login with 8-hour JWT sessions
- Agent identities with hashed, revocable, optionally expiring API tokens
- Project ownership, membership, repository links, keys, colors, and descriptions
- Tasks with a stable project number, description, definition of done, workflow status, priority, type (feature, bug, infra, update, security, docs, chore), assignee, creator, branch, pull request, parent task, due date, estimate, and ordering
- Chronological task notes and progress updates authored by people or agents
- Numbered project phases with goals, one active phase for the board, and phase-grouped list planning
- Five-column drag-and-drop board and sortable-feeling structured list view
- Current-project filtering plus cross-project task search with `⌘K`
- "Needs you" inbox across projects for agent questions (answerable in place), plans, merges, pending decisions, and failed runs
- Persistent notifications for assignments, review requests, and agent questions, with unread state and direct task navigation
- Working settings for account details, default view, text size, agent identities, and API-token lifecycle management
- Shareable `?project=KEY&task=KEY-N` deep links for people and agents
- SQLite or MySQL persistence, validation, project access checks, activity records, and cascade-safe nested tasks
- Interactive API documentation at `http://127.0.0.1:4000/docs/`

## Dashboard examples

The following screenshots show the main project views available in TaskForge:

### Home dashboard

![TaskForge home dashboard example](docs/images/dashboard-example-home.png)

### Board view

![TaskForge board view example](docs/images/dashboard-example-board.png)

### Send to AI

![TaskForge send to AI example](docs/images/dashboard-example-send-to-ai.png)

## Quick start

Requirements: Git, Node.js 22 or newer, and npm 10 or newer. CI uses Node.js 22 LTS. SQLite is bundled for the default development setup; Docker is only needed for local MySQL or browser-test services.

```bash
npm ci
cp .env.example .env
npm run db:seed
npm run dev
# Optional agent runner (separate loopback process):
npm run dev:agents
```

Open `http://127.0.0.1:5173` and use:

```text
Email:    demo@taskforge.local
Password: demo1234
```

SQLite is the default for local development and is created at `data/taskforge.db`. Seeding is idempotent and adds a sample project, people, an agent identity, and ten representative tasks.

The Smithy runner is intentionally excluded from `npm run dev`; configure it separately with the Smithy workspace commands.

Recommended project-owned handoff automations are opt-in; no migration creates them.

## Configuration

The root `.env.example` is the source of truth for local API settings:

```bash
cp .env.example .env
```

Important variables:

| Variable | Local default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `4000` / `127.0.0.1` | API bind address |
| `DATABASE_DRIVER` | `sqlite` | Select `sqlite` or `mysql` |
| `DATABASE_PATH` | `./data/taskforge.db` | SQLite file path |
| `DATABASE_URL` | — | MySQL connection URL |
| `JWT_SECRET` | placeholder | Session signing secret; replace outside local demos |
| `CORS_ORIGIN` | localhost and loopback web origins | Allowed browser origins |
| `TRUST_PROXY` | unset | Trusted proxy addresses, never arbitrary client input |

Never commit `.env`, database files, agent tokens, webhook secrets, or production credentials. Put the API behind TLS before exposing it beyond localhost.

### Production login rate limiting

The API keeps both per-IP and per-account failed-login counters. These counters are process-local, periodically reclaim expired keys, and fail closed for new keys when each limiter's 10,000-entry capacity is full. For production with multiple API workers, apply the shared NGINX ingress limiter in [`deploy/nginx/taskforge-rate-limit.http.conf`](deploy/nginx/taskforge-rate-limit.http.conf) and [`deploy/nginx/taskforge-rate-limit.server.conf`](deploy/nginx/taskforge-rate-limit.server.conf): include the first file in `http {}` and the second in the TLS `server {}` that proxies to an `upstream taskforge_api`. Its shared-memory zone enforces the per-client-IP login request rate across that NGINX instance's worker processes. Keep the rate at or below `LOGIN_RATE_LIMIT_IP`.

If NGINX sits behind a load balancer, configure its real-IP module to trust only that load balancer's addresses so `$binary_remote_addr` represents the client. Configure API `TRUST_PROXY` with only the trusted ingress addresses. When deploying multiple NGINX ingress instances, use a managed/global rate-limiting service or route each client consistently to one ingress; NGINX shared-memory zones do not synchronize between instances. The application per-account limiter remains enabled as defense in depth.

### MySQL development

SQLite is recommended for day-to-day development. To exercise MySQL-specific behavior, start a disposable MySQL 8 instance and set `DATABASE_DRIVER=mysql` and `DATABASE_URL` in a shell or env file. Do not point tests or local migrations at production; the test suite creates and modifies its database.

## Workspace layout

```text
apps/
  api/        Fastify API, SQLite/MySQL schema, seed, integration tests
  web/        React/Vite client
  smithy/     Optional signed Beta runner for configured agent commands
packages/
  contracts/  Shared Zod validation and TypeScript domain types
e2e/          Playwright browser regression tests
AGENTS.md     Contributor and agent development guidance
CLAUDE.md     Claude Code workflow guidance
.github/      GitHub Actions CI workflow
```

## Commands

```bash
npm run dev        # API on :4000 and web app on :5173
npm run build      # Production builds for all workspaces
npm run typecheck  # Strict TypeScript checks
npm test           # Tests for every workspace
npm run db:seed    # Idempotent demo seed
npm run admin:bootstrap # Create or rotate the production administrator
npm run test:e2e     # Browser regression suite (install Chromium once first)
npm run test:e2e:install
```

Workspace-specific commands use npm's workspace flag, for example `npm test -w @taskforge/api`, `npm run typecheck -w @taskforge/web`, or `npm run configure -w @taskforge/smithy -- --file apps/smithy/.env.smithy`.

## Development workflow

1. Create a branch from `main` and keep changes focused.
2. Run `npm ci` after changing branches or the lockfile.
3. Use `npm run dev` for the API and web app; use `npm run dev:agents` only when testing the optional Smithy Beta runner.
4. Add or update focused tests with code changes. Run `npm run typecheck`, `npm run build`, and `npm test` before opening a pull request.
5. For schema changes, use the versioned migration registry and add SQLite/MySQL upgrade coverage.
6. Do not edit generated data, local env files, or unrelated migrations. Describe behavior changes, test commands, and known limitations in the pull request.

## Architecture at a glance

- `apps/web` is the React/Vite browser client and talks to the API through `/api`.
- `apps/api` is a Fastify transport layer over application services, repositories, and the SQLite/MySQL database adapters.
- `packages/contracts` contains shared Zod schemas and TypeScript contracts used by API and web.
- `apps/smithy` is an optional loopback runner. It receives signed webhooks and executes operator-configured commands; the API never launches provider processes.
- `apps/api/src/db/database.ts` applies ordered, ledgered migrations at startup.

Keep SQL and driver-specific behavior in repositories, authorization and orchestration in application services, and request parsing/response presentation in routes.

## Continuous integration

Every pull request and push to `main` runs the required **Quality and SQLite**, **API on MySQL 8**, and **Browser E2E** checks. Browser E2E can be run locally with `npm run test:e2e` after `npm run test:e2e:install`.

The root `package.json` is the single source of truth for the release version;
keep `package-lock.json` synchronized when changing it (for example, with
`npm version --no-git-tag-version <major.minor.patch>`). Every pull request
must increase the strict `MAJOR.MINOR.PATCH` version relative to its base
branch. The `Version guard` check rejects unchanged, lower, or malformed
versions and must be marked as a required status check in the protected
`main`/`master` branch rules.

Every merge to `main` or `master` triggers the **Release tag** workflow. It
validates the manifest and creates an annotated `vMAJOR.MINOR.PATCH` tag on the
exact merged commit. Re-running a workflow is safe when the tag already points
to that commit; a conflicting tag causes a visible failure and must be resolved
before retrying. The workflow has only `contents: write` permission.

## API overview

All application endpoints are under `/api`. Send either a human JWT or agent token as `Authorization: Bearer <credential>`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/login` | Exchange human credentials for a JWT |
| `GET` | `/api/auth/me` | Resolve the current identity |
| `GET/POST` | `/api/projects` | List or create projects |
| `GET/PATCH/DELETE` | `/api/projects/:id` | Read, update, or owner/admin-delete a project |
| `POST` | `/api/projects/:id/members` | Add a person or agent (owner/admin only) |
| `DELETE` | `/api/projects/:id/members/:userId` | Remove a member and unassign their tasks (owner/admin only) |
| `GET/POST` | `/api/projects/:id/tasks` | List or create project tasks |
| `POST` | `/api/projects/:id/tasks/claim` | Atomically claim the next unassigned task whose dependencies satisfy the project policy |
| `GET/POST` | `/api/projects/:id/phases` | List or create project phases |
| `PATCH/DELETE` | `/api/phases/:id` | Activate, edit, or delete a phase |
| `GET/PATCH/DELETE` | `/api/tasks/:id` | Read, update, or delete a task |
| `GET/POST` | `/api/tasks/:id/updates` | Read or post task notes and progress updates |
| `GET/POST` | `/api/tasks/:id/runs` | List or create autonomous agent runs |
| `POST` | `/api/runs/:id/claim` | Claim a run lease |
| `POST/DELETE` | `/api/runs/:id/credential` | Issue or revoke the current lease's task-scoped credential |
| `POST` | `/api/runs/:id/heartbeat` | Renew a run lease |
| `POST` | `/api/runs/:id/complete` | Complete, fail, or cancel a run |
| `GET` | `/api/users` | List people and agents |
| `POST` | `/api/users/agents` | Create an agent identity (admin) |
| `POST/GET` | `/api/users/:id/tokens` | Issue or list token metadata |
| `DELETE` | `/api/users/tokens/:id` | Revoke a token |
| `GET` | `/api/inbox` | List everything waiting on the current user |
| `GET` | `/api/notifications` | List notifications and unread count |
| `PATCH` | `/api/notifications/:id/read` | Mark one notification as read |
| `POST` | `/api/notifications/read-all` | Mark every notification as read |
| `GET` | `/api/search?q=...` | Search accessible tasks across projects |
| `GET` | `/api/context?project=TF&task=TF-4` | Resolve a shared project/task link without UUIDs |

## Contributing

TaskForge is an open-source project and welcomes issues, documentation improvements, tests, and code contributions. Before contributing:

- Search existing issues and pull requests, then describe the user-visible problem and proposed behavior.
- Follow the repository's existing TypeScript, React, Fastify, and migration patterns; avoid broad formatting-only changes.
- Include regression tests for bug fixes and cross-driver tests for persistence changes.
- Never include secrets, real credentials, private repository paths, or generated database files in commits.
- Keep Smithy changes provider-agnostic: provider names are routing labels and commands remain operator configuration.

Pull requests should explain the change, list validation commands, call out skipped checks (for example a local native-module limitation), and identify any migration or rollout considerations. Automated checks are required before merge.

Task dependencies gate autonomous work. `DONE` dependencies always unblock a task; project owners and administrators can choose whether `CANCELLED` dependencies also count as resolved in project settings. Blocked tasks stay visible on the board and through the API with an actionable reason, but claim queries omit them until every dependency reaches an accepted terminal status.

## Troubleshooting

- **The web app cannot reach the API:** confirm the API is listening on `http://127.0.0.1:4000` and the web app on `http://127.0.0.1:5173`; restart `npm run dev` after changing `.env`.
- **`better-sqlite3` reports a `NODE_MODULE_VERSION` mismatch:** use Node.js 22, then run `npm ci` (or rebuild the dependency with `npm rebuild better-sqlite3`) before rerunning tests.
- **A migration fails at startup:** stop the API, back up the database, and read the row-level diagnostics. Do not edit the migration ledger manually.
- **MySQL tests fail:** ensure `TEST_DATABASE_URL` points to a disposable MySQL 8 database that is ready to accept connections; never use a production database.
- **Browser tests fail:** install Chromium with `npm run test:e2e:install`, then rerun `npm run test:e2e`; inspect Playwright traces and screenshots from `test-results/`.

## Production notes

- Set a long random `JWT_SECRET`; startup refuses the development secret when `NODE_ENV=production`.
- Restrict the comma-separated `CORS_ORIGIN` list to the deployed web origin(s). Local development accepts both `localhost` and `127.0.0.1`.
- API tokens are only returned once. Only their SHA-256 hashes and non-secret prefixes are stored.
- Use MySQL 8 or newer in production. TaskForge creates its empty schema during API startup. Configure the server with:

  ```dotenv
  DATABASE_DRIVER=mysql
  DATABASE_URL=mysql://taskforge:URL_ENCODED_PASSWORD@127.0.0.1:3306/taskforge
  ```

- On the first deployment, temporarily set `ADMIN_EMAIL`, `ADMIN_PASSWORD` (at least 12 characters), and optionally `ADMIN_NAME`, then run `npm run admin:bootstrap`. Remove those bootstrap values after the command succeeds. Running it again safely rotates the matching human administrator's password.
- SQLite remains available for local development. Set `DATABASE_DRIVER=sqlite` and `DATABASE_PATH=./data/taskforge.db`; no MySQL service is needed.
- Database upgrades run as ordered, ledgered startup migrations. Back up production before upgrades and read row-level diagnostics before retrying a failed startup.
- Move a workspace between computers with a secure backup: `npm run backup:create -w @taskforge/api -- --output ./backups/taskforge-$(date +%Y%m%d-%H%M%S).tar.gz --include-secrets`. This contains the full database and task attachments; MySQL backups include every table in the selected database, including binary fields. Copy the archive securely, configure the new computer with the same database driver and a compatible schema, then restore with `npm run backup:restore -w @taskforge/api -- --input ./backups/taskforge-YYYYMMDD-HHMMSS.tar.gz --force`. Secure archives contain password hashes, API tokens, and webhook credentials, so protect them like production credentials. The archive does not contain application source, `.env` configuration, Git repositories, or Smithy worktrees; move or clone those separately and recreate machine-specific settings. Run restore only against the intended target database and attachment directory.
- To exercise the same API suite against a dedicated empty MySQL database, run `TEST_DATABASE_URL=mysql://... npm run test:mysql -w @taskforge/api`. The test database is modified and must never point at production.
- Put the API behind TLS before issuing real credentials.

## Design choices

Humans receive short-lived JWTs, while Smithy keeps an opaque machine token for its control-plane API calls. After claiming a run, Smithy obtains a separate `tfr_` credential for the provider process. That credential is limited to the assigned project, task, run, and current lease attempt; it expires after at most 45 minutes, becomes invalid when the lease expires or rotates, and is revoked when the run completes or on explicit revocation. Smithy launches provider commands with a minimal environment containing only safe process settings, `TASKFORGE_API_URL`, and the run-scoped credential/context variables. Provider processes do not inherit `SMITHY_PROVIDERS`, webhook secrets, Smithy's long-lived TaskForge token, or unrelated credential variables.

Smithy also runs each provider inside the task's dedicated worktree with an OS sandbox policy configured by `SMITHY_SANDBOX_POLICY`. The default required policy uses `sandbox-exec` on macOS and `bwrap` plus `prlimit` on Linux; startup fails visibly when the required backend is unavailable. Operators can grant extra read/write paths, inherited non-secret environment names, and explicit network destinations, while CPU time, memory, wall-clock runtime, process count, and captured output remain bounded. Network is denied by default. The shared Git directory is read-only except for its object, ref, and log stores; hooks, repository configuration, and the worktree `.git` pointer stay read-only. On macOS, child execution is permitted but Mach service lookup is limited to preferences, trust, identity, logging, and DNS services used by provider tooling. Bubblewrap supports isolated networking or an explicit all-network grant; granular hostname rules fail closed unless a network-filtering backend is supplied. Policy violations are recorded as redacted run failures, and cancellation terminates the provider process group. See [`apps/smithy/.env.example`](apps/smithy/.env.example) for the complete policy shape. Setting `mode` to `disabled` is an explicit development escape hatch and should not be used for autonomous production runs.

Smithy's loopback-only `POST /jobs/:eventId/cancel` control endpoint is disabled unless `SMITHY_CANCEL_SECRET` is configured (at least 32 characters). Authorized callers send the exact JSON body `{"eventId":"..."}` and `X-TaskForge-Signature` using the same timestamped HMAC-SHA256 format as agent webhooks (`t=<unix-seconds>,v1=<hex HMAC of "<timestamp>.<exact-body>">`). Requests without a valid, fresh signature are rejected, so a cross-site browser form cannot cancel jobs. Keep this secret in the operator's private environment file and share it only with trusted control clients.

## Autonomous delivery handoff states

Smithy persists handoff evidence by `runId`. `IN_PROGRESS` with a pending handoff means work or recovery is active; a failed handoff exposes a redacted publication or credential error for retry. `PUBLISHED` records the pushed branch, head SHA, and pull-request metadata, and is required before `READY_FOR_REVIEW`. Restarts and reassignment reuse the existing branch and run evidence, while duplicate callbacks are safe to retry. Review approval and merge remain separate human-authorized steps; a successful provider run never implies `APPROVED` or `DONE`.

New projects require independent agent review by default. Project owners can configure the required reviewer count and optionally restrict approval to selected agent members in project settings. Task gates bind the implementation run, implementing agent, reviewer approvals, and CI evidence to one head SHA; a new head invalidates the approvals. The implementing agent cannot approve that head, and the current policy is checked again before a project owner or administrator authorizes a merge.

## Fix escalation

Escalation is off by default. A project owner or administrator can turn it on in project settings, or with `PATCH /api/projects/:projectId` and `{"escalationPolicy":{"agentId":"<uuid or null>","model":"<label or null>","afterFixRequests":1}}`; set it to `null` to turn it off. From the configured fix request onward, TaskForge assigns the fix run to that agent, asks for that model, or both. The task's **Agents** tab and timeline show the model and the reason.

Model labels are provider-neutral. Map them to commands in Smithy with an optional `models` object on the provider, for example `"model":"fast","models":{"strong":"my-agent --model strong -p {prompt}"}`. When the agent is missing, offline, paused, at capacity, or has no webhook, normal routing is used; when Smithy does not know the model, its default command runs. Both leave a note on the task. Choosing an assignee by hand in the same change as the fix request also keeps normal routing. Once a task has escalated, no agent that published implementation or fix work for it can approve it under independent review.

## Agent usage and budgets

Smithy records wall-clock runtime for every provider attempt. Provider-neutral commands can additionally emit one or more single-line `TASKFORGE_USAGE: {"inputTokens":100,"outputTokens":20,"costMicros":5000,"toolCalls":3}` envelopes; Smithy aggregates valid non-negative counters and submits one idempotent event before the run completion callback. Set the optional provider `model` label in `SMITHY_PROVIDERS` to group usage by model. Retries and operator-forced delivery cycles are derived by TaskForge from durable run state rather than trusted provider input.

Authenticated project members can inspect current or historical aggregates with `GET /api/projects/:projectId/agent-usage`, optionally filtered by `phaseId`, `taskId`, `provider`, or `model`; per-run history is available at `GET /api/runs/:runId/usage` and project totals appear on the dashboard. Project owners and administrators configure project, phase, or task limits through `/api/projects/:projectId/agent-budgets/:scope/:scopeId`. `WARN` records an audit event, `PAUSE` fences the active run and revokes its credential, and `BLOCK` prevents new runs and claims after the limit is reached. Usage events remain immutable, and retrying the same run/event identifier never charges it twice.

## Agent evidence and provenance

Agents record structured evidence with `POST /api/runs/:runId/artifacts`. Supported types cover changed files, commits, test results, coverage, screenshots, tool outcomes, prompt versions, model versions, and execution-environment fingerprints. Every artifact is bound to its task, run, and head SHA; TaskForge stores its post-redaction SHA-256 digest and immutable content. Repeating the same type, head, and content upload returns the original record, so retries and Smithy restarts do not create duplicates. Each run accepts at most 100 artifacts of up to 5 MB each.

Only the current run lease owner using a run-scoped `task:artifact` credential, the project owner, or an administrator can upload evidence. Project members can inspect provenance in the task's **Agents** tab or with `GET /api/tasks/:taskId/artifacts`; content downloads expose a `Content-Digest` header for integrity verification. Text, JSON, names, and metadata are redacted before hashing and persistence, and secrets must never be submitted as binary artifacts. Smithy records prompt, provider/model, and environment evidence automatically after a successful provider execution.

Gate evidence may declare `requiredArtifactTypes` through `PUT /api/tasks/:taskId/gate`. Approval then fails closed until each required type exists for that exact head SHA. Changing the head invalidates the prior gate evidence and artifact requirements are evaluated against the replacement head.

### Visual proof for UI changes

Upload captures as `SCREENSHOT` artifacts: PNG, JPEG, or WebP images, or short MP4/WebM recordings, up to 5 MB. Set `metadata.stage` to `BEFORE` or `AFTER`; without it, a name starting with `before` counts as Before and anything else as After. The task's **Agents** tab shows the newest commit's captures side by side and plays recordings.

TaskForge reads the `CHANGED_FILES` artifacts to decide what a change needs. Stylesheets, HTML, and component files (`.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`), plus scripts in top-level `public/`, `components/`, or `pages/` directories, count as UI; tests and stories do not. A UI change needs an After capture for the head SHA under review, plus a Before capture unless every UI file is in the artifact's optional `metadata.added` list. Until then, gate approval, gate merge, and moving the task to the project's approved status fail and name the missing capture. If the current head has no changed-files record, the latest one for the task is used. A task with no changed-files record is not checked; add `CHANGED_FILES` to `requiredArtifactTypes` to enforce one.

The first approval attempt without proof, while the task is in review, returns it to the implementing agent with a fix run. This happens once per task. After that, or when no implementing agent can take it, the task moves to `PENDING_DECISION` where enabled and the project owner is notified.

Smithy records changed files after implementation and fix runs by comparing the branch with the main branch. Projects that merge into phase branches must upload `CHANGED_FILES` themselves.

## Delivery Monitor

See the complete [Delivery Monitor operator runbook](docs/DELIVERY_MONITOR_RUNBOOK.md) for setup, recovery, and troubleshooting.

The Delivery Monitor is an optional worker that polls pull requests attached to tasks in the configured project workflow approval status (`agentWorkflow.approved`). It is deliberately separate from Smithy and uses a least-privilege GitHub App. Start it with `npm run dev:delivery-monitor`; run one poll with `npm run delivery-monitor:sync`.

Configuration is supplied through environment variables: `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID`, and `GITHUB_PRIVATE_KEY` (all three are required together), `DELIVERY_MONITOR_POLL_INTERVAL_MS` (default 60000, 5 seconds–15 minutes), `DELIVERY_MONITOR_BATCH_SIZE` (default 100, maximum 500), and `DELIVERY_MONITOR_LEASE_DURATION_MS` (default 120000). Credentials are never written to logs or TaskForge updates. Polling is disabled with `DELIVERY_MONITOR_ENABLED=false`.

The monitor accepts only `https://github.com/{owner}/{repository}/pull/{number}` URLs. A GitHub `merged_at` value maps to `DONE`; a closed, unmerged pull request maps to `CANCELLED`; open and draft requests remain in the approval workflow. Projects must explicitly enable both `DONE` and `CANCELLED` as available statuses before transitions are attempted.

The GitHub App needs repository **Metadata: read**, **Contents: read**, and **Pull requests: read** permissions, installed only on repositories being monitored. It does not need write, issue, workflow, or administration permissions. Operators see redacted error categories: `AUTHENTICATION`, `PERMISSION`, `RATE_LIMIT`, `NOT_FOUND`, `INVALID_URL`, `NETWORK`, `TIMEOUT`, and `UNKNOWN`. For disabled destination statuses, missing App installation, or malformed URLs, correct the project status configuration or installation and retry; never paste a token or private key into diagnostics.
