# Development guide

Back to the [README](../README.md). See also [AGENTS.md](../AGENTS.md).

## Workspace layout

```text
apps/
  api/        Fastify API, SQLite/MySQL schema, seed, integration tests
  web/        React/Vite client
  smithy/     Optional signed Beta runner for configured agent commands
  one-above-all/ Optional service that runs a project's active phase
  merge-worker/ Optional service that reports CI results and merges authorized commits
  mcp/        Optional MCP server that gives agents typed TaskForge tools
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
npm run dev:manager # Optional One Above All service
npm run build      # Production builds for all workspaces
npm run typecheck  # Strict TypeScript checks
npm test           # Tests for every workspace
npm run db:seed    # Idempotent demo seed
npm run admin:bootstrap # Create or rotate the production administrator
npm run test:e2e     # Browser regression suite (install Chromium once first)
npm run test:e2e:install
npm run test:docker  # Build and check the Docker image; add "-- mysql" for MySQL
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
- `apps/one-above-all` is an optional polling service for [managed projects](ONE_ABOVE_ALL.md). It uses only the HTTP API and stores nothing. `decide.ts` holds its rules as a pure function, and the API checks every action again. `test/loop.test.ts` runs it with the real API and Smithy.
- `apps/merge-worker` is an optional polling service for [merging authorized commits](MERGE_WORKER.md). It is the only component with GitHub write access. It stores nothing, and the API checks every rule again before each merge.
- `apps/mcp` is an optional stdio [MCP server](MCP.md). It calls the API with the agent's token and makes no authorization decisions of its own.
- `apps/api/src/db/database.ts` applies ordered, ledgered migrations at startup.

Keep SQL and driver-specific behavior in repositories, authorization and orchestration in application services, and request parsing/response presentation in routes.

## Continuous integration

Every pull request and push to `main` runs the required **Quality and SQLite**, **API on MySQL 8**, and **Browser E2E** checks. **Docker image** builds the image and checks startup, sign-in, container replacement, and backup and restore with SQLite and MySQL. Browser E2E can be run locally with `npm run test:e2e` after `npm run test:e2e:install`.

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

## Contributing

TaskForge is an open-source project and welcomes issues, documentation improvements, tests, and code contributions. Before contributing:

- Search existing issues and pull requests, then describe the user-visible problem and proposed behavior.
- Follow the repository's existing TypeScript, React, Fastify, and migration patterns; avoid broad formatting-only changes.
- Include regression tests for bug fixes and cross-driver tests for persistence changes.
- Never include secrets, real credentials, private repository paths, or generated database files in commits.
- Keep Smithy changes provider-agnostic: provider names are routing labels and commands remain operator configuration.

Pull requests should explain the change, list validation commands, call out skipped checks (for example a local native-module limitation), and identify any migration or rollout considerations. Automated checks are required before merge.

## Troubleshooting

- **The web app cannot reach the API:** confirm the API is listening on `http://127.0.0.1:4000` and the web app on `http://127.0.0.1:5173`; restart `npm run dev` after changing `.env`.
- **`better-sqlite3` reports a `NODE_MODULE_VERSION` mismatch:** use Node.js 22, then run `npm ci` (or rebuild the dependency with `npm rebuild better-sqlite3`) before rerunning tests.
- **A migration fails at startup:** stop the API, back up the database, and read the row-level diagnostics. Do not edit the migration ledger manually.
- **MySQL tests fail:** ensure `TEST_DATABASE_URL` points to a disposable MySQL 8 database that is ready to accept connections; never use a production database.
- **Browser tests fail:** install Chromium with `npm run test:e2e:install`, then rerun `npm run test:e2e`; inspect Playwright traces and screenshots from `test-results/`.
