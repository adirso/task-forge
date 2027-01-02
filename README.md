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
- 📥 **One inbox for you.** Questions, plans, merges, decisions, and failed runs land in **Needs you**, with optional [Telegram alerts](docs/DEPLOYMENT.md#telegram-alerts).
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
| 🤖 **Delegate** | Agent identities with scoped tokens, routing by skill, plan approval, and one-click **Send to AI** prompts |
| 🔍 **Verify** | Independent reviews, findings, CI gates, visual proof, and SHA-bound evidence |
| 💸 **Control** | Token, cost, and runtime tracking, budgets that warn, pause, or block, and a comparison of how agents and models perform |
| 🔀 **Deliver** | Phase branches, pull request tracking, and an optional monitor that closes tasks when GitHub merges |
| 🛟 **Operate** | Project archive, database backup and restore, agent health, and webhook delivery history |

<details>
<summary><b>🆕 Recently added</b></summary>
<br>

- **Visual proof:** UI changes need before and after captures before approval
- **Fix escalation:** send fixes to a stronger agent or model after a failed review
- **Needs you inbox:** one place for everything waiting on you
- **Project archive:** hide finished projects and restore them any time
- **Backups:** export and restore the database from Settings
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

Leave a task's branch empty unless that branch already exists; the agent creates one.

</details>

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

[Development](docs/DEVELOPMENT.md) · [Deployment](docs/DEPLOYMENT.md) · [Agent delivery](docs/AGENT_DELIVERY.md) · [API](docs/API.md) · [MCP server](docs/MCP.md) · [Delivery Monitor](docs/DELIVERY_MONITOR_RUNBOOK.md) · [Agent guide](AGENTS.md) · [MIT License](LICENSE)

</div>

### Optional Smithy worktree setup

Set `SMITHY_WORKTREE_SETUP` in Smithy's environment. Omit it to keep the default checkout behavior.

```dotenv
SMITHY_WORKTREE_SETUP={"copyIgnored":["node_modules",".cache"],"commands":["npm run build"],"networkAllow":[],"cleanup":true}
```

Smithy seeds missing ignored folders from the base clone using copy-on-write when available. Only list disposable, secret-free caches. Smithy filters common credential names, dotenv files and external links. It cannot identify arbitrary secrets embedded in cache content. Existing directories stay untouched.

Commands run in order without a shell before the provider starts. A successful setup is reused until the configuration or a dependency lockfile changes. Failed commands stop the run and retry on the next attempt. For fresh installs use `"commands":["npm ci"]` with setup-only `"networkAllow":["*"]` and omit `node_modules` from the copy list. This permits unrestricted outbound access for install scripts. The provider keeps its own network policy. Setup requires a sandbox even when provider sandboxing is disabled, gets a temporary home and no inherited credentials, and can read the checkout. Keep credentials out of the worktree.

With `cleanup` enabled, a matching DONE webhook triggers non-forced removal only when a remote-tracking ref contains HEAD and the checkout is clean apart from declared ignored caches. Other ignored files prevent removal.
