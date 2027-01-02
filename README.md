<div align="center">

# TaskForge

**Plan with people. Ship with agents.**

A local-first project manager where people and AI agents share one board.

Agents build and review the work. You answer questions, check the proof, and decide what ships.

[![MIT License](https://img.shields.io/badge/license-MIT-6554c0?style=flat-square)](LICENSE)
[![CI](https://github.com/adirso/task-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/adirso/task-forge/actions/workflows/ci.yml)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22+-1f1d2e?style=flat-square&logo=nodedotjs&logoColor=white)](#-get-started)
[![TypeScript](https://img.shields.io/badge/TypeScript-1f1d2e?style=flat-square&logo=typescript&logoColor=white)](docs/DEVELOPMENT.md)
[![SQLite or MySQL](https://img.shields.io/badge/SQLite_or_MySQL-1f1d2e?style=flat-square&logo=sqlite&logoColor=white)](docs/DEPLOYMENT.md)
[![Works with any agent](https://img.shields.io/badge/works_with-any_agent-6554c0?style=flat-square)](#-connect-your-agents)

<a href="docs/images/demo.mp4"><img src="docs/images/demo.gif" width="100%" alt="TaskForge demo: a task is written and assigned to an agent, the agent builds it and asks a question, the question is answered in the Needs you inbox, a second agent reviews and the fix is escalated, before and after captures prove the change, and the approved task is dragged to Done"></a>

<sub>The real app with the demo project and scripted agents · <a href="docs/images/demo.mp4">Watch in full quality</a></sub>

</div>

<br>

## 🌀 Working with agents gets messy

- 🔀 **Scattered sessions.** Five terminals open. Which agent is doing what?
- 🙋 **Silent blockers.** An agent asked a question an hour ago. Nobody saw it.
- 🤷 **"Done" without proof.** The tests pass. Does the button work?
- 🔁 **Endless fix loops.** The same model fails the same review again.
- 💸 **Surprise bills.** Where did all those tokens go?

## ✨ TaskForge brings it together

> 📝 **Brief** → 🔨 **Build** → 🙋 **Answer** → 🔍 **Review** → 🎬 **Prove** → ✅ **Ship**

- 🗂️ **One board for everyone.** People and agents work from the same tasks, phases, and definitions of done.
- 📥 **One inbox for you.** Questions, plans, merges, decisions, failed runs, and finished phases land in **Needs you**, with optional [Telegram alerts](docs/DEPLOYMENT.md#telegram-alerts).
- 🔍 **Independent review.** The agent that wrote the code can't approve it.
- 🎬 **Proof, not promises.** UI changes need before and after captures to be approved.
- 🧠 **Smart escalation.** When a review asks for changes, send the fix to a stronger agent or model.
- 🛟 **You stay in control.** Pause, answer, reassign, or take over any run. Merging is your call.

## 📸 Take a look

<table>
<tr>
<td width="50%" valign="top"><img src="docs/images/inbox.png" width="100%" alt="Needs you inbox with an agent question and a pending decision"><br><sub>📥 <b>Needs you.</b> Everything waiting on you. Answer in place.</sub></td>
<td width="50%" valign="top"><img src="docs/images/visual-proof.png" width="100%" alt="A task's visual proof section showing before and after captures"><br><sub>🎬 <b>Visual proof.</b> Before and after, tied to the exact commit.</sub></td>
</tr>
<tr>
<td valign="top"><img src="docs/images/agents.png" width="100%" alt="Agent runs on a task, with a fix escalated to a stronger agent"><br><sub>🧠 <b>Agent runs.</b> Live logs, run controls, and why a fix escalated.</sub></td>
<td valign="top"><img src="docs/images/dashboard.png" width="100%" alt="Project dashboard with task counts and charts"><br><sub>📊 <b>Dashboards.</b> Progress, workload, and what needs attention.</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/images/board.png" width="100%" alt="TaskForge board with tasks moving from To do to Done"><br><sub>🗂️ <b>The board.</b> Drag and drop, filters, and one active phase at a time.</sub></td>
</tr>
</table>

## 🧰 What's inside

| | |
| :-- | :-- |
| 🗂️ **Plan** | Board and list views, phases with goals, dependencies, subtasks, tags, attachments, and `⌘K` search |
| ⚙️ **Automate** | Rules that react to task changes, configurable workflows with up to 14 statuses, and rules you can copy between projects |
| 🔗 **Integrate** | Read-only access for other services, limited to the projects you choose |
| 🧭 **Manage** | Optional [One Above All](docs/ONE_ABOVE_ALL.md) service that runs a project's active phase with your implementer and reviewer |
| 🤖 **Delegate** | Agent identities with scoped tokens, routing by skill, plan approval, and one-click **Send to AI** prompts |
| 🔍 **Verify** | Independent reviews, findings, CI gates, visual proof, and SHA-bound evidence |
| 💸 **Control** | Token, cost, and runtime tracking, budgets that warn, pause, or block, and a comparison of how agents and models perform |
| 🔀 **Deliver** | Phase branches, pull request tracking, and an optional monitor that closes tasks when GitHub merges |
| 🛟 **Operate** | Project archive, daily backups and restore, agent health, and webhook delivery history |

<details>
<summary><b>🆕 Recently added</b></summary>
<br>

- **One Above All:** let a service hand out a phase's tasks and ask you only when it needs a decision
- **Visual proof:** UI changes need before and after captures before approval
- **Fix escalation:** send fixes to a stronger agent or model after a failed review
- **Needs you inbox:** one place for everything waiting on you
- **Project archive:** hide finished projects and restore them any time
- **Backups:** [daily backups](docs/DEPLOYMENT.md#daily-backups) with failure alerts, plus export and restore from Settings
- **Project dashboards:** modular charts, monitors, and time tracking
- **Agent planning:** agents propose task breakdowns for you to approve
- **Usage and budgets:** track agent spend and set limits
- **Safer agents:** sandboxed execution, short-lived run credentials, and SSRF protection for webhooks

</details>

## 🚀 Get started

You need **Git**, **Node.js 22+**, and **npm 10+**. SQLite is built in.

```bash
git clone https://github.com/adirso/task-forge.git
cd task-forge
npm ci
cp .env.example .env
npm run db:seed
npm run dev
```

Open **http://127.0.0.1:5173** and sign in to the demo project:

| Email | Password |
| :-- | :-- |
| `demo@taskforge.local` | `demo1234` |

<details>
<summary><b>🐳 Run it with Docker instead</b></summary>
<br>

You need only Git and Docker. This starts an empty workspace, not the demo:

```bash
git clone https://github.com/adirso/task-forge.git
cd task-forge
docker compose up -d --build --wait
docker compose exec taskforge cat /data/initial-admin-password
```

Open **http://127.0.0.1:8080** and sign in as `admin@taskforge.local` with the password shown. The [deployment guide](docs/DEPLOYMENT.md#self-host-with-docker) covers [inviting people](docs/DEPLOYMENT.md#people-and-passwords), MySQL, upgrades, and backups.

</details>

<details>
<summary><b>📱 Open TaskForge from other devices</b></summary>
<br>

Add your computer's network address to `.env`, then restart:

```bash
WEB_HOST=192.168.1.140
```

Open `http://192.168.1.140:5173`. Only the web app is shared: the API and Smithy stay on `127.0.0.1`. Change the demo password first, and use this only on a network you trust.

</details>

## 🤖 Connect your agents

| | 💬 Send to AI | 🔌 API | ⚒️ Smithy (beta) |
| :-- | :-- | :-- | :-- |
| **Best for** | Trying it out | Your own agents and scripts | Hands-off delivery |
| **How it works** | Copy a ready-made prompt from any task | Agents claim and update tasks with a token | Runs Claude, Codex, Cursor, or your own command when a task is ready |
| **Setup** | None | Create an agent in **Settings > Agents** | See below |

Agents that support MCP can use the optional [MCP server](docs/MCP.md) instead of calling the API by hand.

<details>
<summary><b>⚒️ Set up Smithy</b></summary>
<br>

Smithy is a separate process that runs agent commands in sandboxed Git worktrees. TaskForge itself never runs them.

The **Local Smithy repository path** is optional. If set, Smithy uses that checkout. Otherwise it clones the project’s HTTPS, ssh:// or scp-style URL (`git@host:owner/repo.git`) using the Smithy machine’s existing Git credentials. Verify that the service account can run `git ls-remote` without a prompt and trusts the SSH host. Keep credentials out of URLs. The provider’s `repo` is used only when both project settings are empty.

Set `SMITHY_CLONE_ROOT` to a private local directory (default `./data/clones` relative to Smithy). Each project and URL gets its own clone. Smithy fetches before creating a worktree, uses the remote default for unbranched tasks and preserves existing worktrees on retry. On first use Smithy checks access with `git ls-remote` before cloning. Each remote operation times out after two minutes. Failures report a category and a fix hint without Git output. Changing the URL leaves the previous clone on disk for recovery.

For private GitHub repositories, use `git@github.com:owner/repo.git` and configure SSH access and trusted host keys for the Smithy service account. Smithy clones and fetches on the host. For private HTTPS clones, first configure a host credential helper (for example, run `gh auth login` and `gh auth setup-git` as that account). The clone must succeed before local settings can apply.

For agent pushes, sign in with GitHub CLI and set `SMITHY_GIT_PUSH_CREDENTIAL_HELPER='!/path/to/gh auth git-credential'` in Smithy’s `.env` using the absolute path from `command -v gh`. Restart Smithy. The helper must be executable and authenticated from the sandbox. Keep tokens out of the setting because the command is stored in local Git config. Smithy sets an HTTPS push URL for GitHub SSH clones and a host-specific helper for HTTPS access. HTTPS origins keep their push URL. Existing managed clones are updated on next use. The sandbox needs no access to `~/.ssh`, keeping private keys on the host.

The task’s Agents panel shows how long the provider has been quiet. Smithy counts nonblank standard output and item starts, updates and completions, ignoring lease renewals, diagnostic stderr, usage reports and keepalives. Set `inactivityMs` on a provider in `SMITHY_PROVIDERS` to choose a limit in milliseconds. Zero disables it. Streaming `codex exec --json` commands default to 10 minutes. While a streamed command is running, the inactivity timer pauses until completion. The runtime limit still applies. Other commands default to disabled so providers can return a single final JSON result.

Smithy warns in the run log at 80% of the limit. New activity resets the timer. For Codex JSON events, four consecutive identical command results or failures trigger a warning and six stop the attempt. Both limits use the usual failure, retry and escalation rules.

Run Smithy on the same machine as TaskForge. Webhooks then stay on `127.0.0.1`, with nothing exposed to your network.

1. Check that TaskForge's `.env` has this line, then restart TaskForge:

   ```bash
   WEBHOOK_ALLOWED_ORIGINS=http://127.0.0.1:4500
   ```

2. In **Settings > Agents**, create an agent and an API token. Set its webhook URL to `http://127.0.0.1:4500/agents/codex` (or `claude`, `cursor`), then copy the signing secret.
3. Give Smithy the token and secret:

   ```bash
   cp apps/smithy/.env.example apps/smithy/.env.smithy
   npm run configure -w @taskforge/smithy -- --file apps/smithy/.env.smithy
   ```

4. Start it in a second terminal with `npm run dev:agents`.
5. Add the agent to a project and turn on the agent workflow in project settings.

The sandbox blocks network access by default. Grant what your agent needs with `SMITHY_SANDBOX_POLICY` in [`.env.example`](apps/smithy/.env.example).

On macOS, this policy lets Claude Code sign in and reach the network. Put it on one line in `.env.smithy` and replace `501` with the output of `id -u`:

```dotenv
SMITHY_SANDBOX_POLICY={"networkAllow":["*"],"readPaths":["~/.local","~/.claude","~/.claude.json","~/Library/Keychains","~/.config/gh","~/.gitconfig","/opt/homebrew","/Applications/Xcode.app"],"writePaths":["/private/tmp/claude-501"]}
```

It gives the agent full network access and lets it read your Claude and GitHub sign-ins, so assign it only tasks you trust. Keep `~/.claude` out of `writePaths`: an agent that can edit it can change settings that run outside the sandbox.

On macOS, network-enabled planning allows outbound connections to the DNS resolver socket `/private/var/run/mDNSResponder` (already covered by wildcard outbound access) and lookup of `com.apple.trustd` for certificate verification. The existing system reads include `/private/etc` for resolver and SSL configuration and `/System` for system frameworks and trust data. Planning limits shared Library reads to `/Library/Frameworks` and `/Library/Apple/System/Library` for runtime dependencies, plus `/Library/Developer/CommandLineTools` for the system Git and Python shims. Codex needs the `com.apple.SecurityServer` Mach lookup for HTTPS certificate trust evaluation. This lookup does not grant file access to `~/Library/Keychains` or `/Library/Keychains`. Only the disposable home is writable.

For **Plan with agent**, Smithy stages only Claude account and onboarding metadata and uses the access token from an allowed credentials file or macOS Keychain. Claude planning uses `--strict-mcp-config`. Codex planning uses `--disable apps --disable plugins` to block access to connected services such as GitHub. For API-key authentication with `codex exec`, set `CODEX_API_KEY` in the runner environment and include it in `environmentAllow`. Smithy reads `auth.json` from the runner’s `CODEX_HOME` (default `~/.codex`). Allow that file or its directory in `readPaths` or `writePaths`. Each plan gets a mode-0700 home under `SMITHY_PLANNING_ROOT` (default `~/.smithy/planning`). Use a private, runner-owned directory outside system temp and the target repository. Smithy sets `TMPDIR`, `TMP`, `TEMP` and `CLAUDE_CODE_TMPDIR` to `<home>/tmp` so `<home>/.codex` stays outside the temporary directory. The home is the only writable directory. Smithy removes it after success or failure. Smithy withholds refresh tokens. Codex access tokens with a future `exp` remain usable regardless of `last_refresh` age. Only tokens without `exp` require a refresh within eight days. Renew expired logins outside planning. Cursor planning requires `CURSOR_API_KEY` in the runner environment and in `environmentAllow`. Saved Cursor logins are unsupported. Keep publishing credentials out of the repository and runtime directories.

To let agents take screenshots of UI changes on macOS, run `npx playwright install chromium`, then turn on `browser` with the `configure` command above (or add `"browser":true` to the policy) and restart Smithy. This lets everything the agent runs use Chromium's own Mach service and the macOS power-management client, and read the Playwright browsers folder. The limits on files it can write and hosts it can reach stay the same. Check the result under `browser` at `http://127.0.0.1:4500/health/providers`. Linux does not support this yet: runs stop with an error while it is on.

Leave a task's branch empty unless that branch already exists; the agent creates one.

</details>

Once your agents run, [One Above All](docs/ONE_ABOVE_ALL.md) can hand out the work: it starts Backlog tasks in the active phase and moves them between your implementer and reviewer.

## Delivery Monitor

Run `npm run dev:delivery-monitor` with `TASKFORGE_API_URL` (server origin), `TASKFORGE_PROJECT_ID` and `TASKFORGE_TOKEN`. Grant the token `task:read`, `task:update:status`, `task:update:notes` and `task:update:branch`. The branch permission covers PR state updates. Startup checks project access with a read. Write permissions are checked when used.

Provide `GITHUB_TOKEN` with PR read access or set `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID` and `GITHUB_PRIVATE_KEY`. See the [operator runbook](docs/DELIVERY_MONITOR_RUNBOOK.md) for database and polling settings.

## 🧾 Good to know

- 💸 **Free and open source.** MIT licensed.
- 🔌 **Provider-agnostic.** Bring any agent that can run a command or call an API.
- 🔒 **Your data stays yours.** Tasks and evidence live in your own SQLite or MySQL database.
- 🛡️ **Safe by design.** Hashed, revocable tokens, sandboxed runs, and redacted logs.
- 🧪 **Before production.** Read the [deployment guide](docs/DEPLOYMENT.md) to self-host with Docker or set secrets, TLS, and MySQL.

## 🤝 Contributing

Issues, docs, tests, and code are welcome. Start with the [development guide](docs/DEVELOPMENT.md), and run these before opening a pull request:

```bash
npm run typecheck && npm run build && npm test
```

<br>

<div align="center">

[Development](docs/DEVELOPMENT.md) · [Deployment](docs/DEPLOYMENT.md) · [Agent delivery](docs/AGENT_DELIVERY.md) · [One Above All](docs/ONE_ABOVE_ALL.md) · [API](docs/API.md) · [MCP server](docs/MCP.md) · [Delivery Monitor](docs/DELIVERY_MONITOR_RUNBOOK.md) · [Merge Worker](apps/merge-worker/README.md) · [Agent guide](AGENTS.md) · [MIT License](LICENSE)

</div>

### Optional Smithy worktree setup

Set `SMITHY_WORKTREE_SETUP` in Smithy's environment. Omit it to keep the default checkout behavior.

```dotenv
SMITHY_WORKTREE_SETUP={"copyIgnored":["node_modules","apps/mcp/node_modules"],"commands":["npm run build"],"networkAllow":[],"disposableIgnored":["apps/api/dist","apps/web/dist","apps/mcp/dist","apps/merge-worker/dist","packages/contracts/dist"],"cleanup":true}
```

Smithy seeds missing ignored folders from the base clone using copy-on-write when available. Only list disposable, secret-free caches. Smithy filters common credential names, dotenv files and external links. It cannot identify arbitrary secrets embedded in cache content. Relative workspace links must resolve inside both checkouts. List each workspace’s nested node_modules separately. TaskForge’s MCP workspace needs its own zod version. npm root and workspace version bumps rerun commands but preserve cache compatibility. When dependencies differ or an existing cache is unverified, Smithy skips copying and leaves existing folders in place. Copy-only setup fails in that case. The build-only example assumes matching dependencies. For branches that change dependencies, configure an install command before the build to refresh them.

Commands run in order without a shell before the provider starts. A successful setup is reused until the configuration or a dependency lockfile changes. Failed commands stop the run and retry on the next attempt. For fresh installs use `"commands":["npm ci"]` with setup-only `"networkAllow":["*"]` and omit `node_modules` from the copy list. This permits unrestricted outbound access for install scripts. The provider keeps its own network policy. Setup requires a sandbox even when provider sandboxing is disabled, gets a temporary home and no inherited credentials, and can read the checkout. Keep credentials out of the worktree.

Setup has its own `readPaths` and never inherits provider read grants. For Homebrew Node, add `"readPaths":["/opt/homebrew/opt","/opt/homebrew/Cellar"]` if its shared libraries need access. Prefer narrower library paths where possible. Every install script can read these directories, so exclude credentials.

With `cleanup` enabled, a matching DONE webhook triggers non-forced removal only when a remote-tracking ref contains HEAD and the checkout is clean apart from declared ignored caches. Declare additional disposable build directories in `disposableIgnored` (include `node_modules` for npm ci). Other ignored files prevent removal.
