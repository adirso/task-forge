<div align="center">

# TaskForge

**The open-source software factory.**

Give it a phase of work. AI agents plan, build, review, and prove it, and you decide what ships.

Our goal is a fully autonomous line, from brief to merged code.

[![MIT License](https://img.shields.io/badge/license-MIT-6554c0?style=flat-square)](LICENSE)
[![CI](https://github.com/adirso/task-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/adirso/task-forge/actions/workflows/ci.yml)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22+-1f1d2e?style=flat-square&logo=nodedotjs&logoColor=white)](#-get-started)
[![TypeScript](https://img.shields.io/badge/TypeScript-1f1d2e?style=flat-square&logo=typescript&logoColor=white)](docs/DEVELOPMENT.md)
[![SQLite or MySQL](https://img.shields.io/badge/SQLite_or_MySQL-1f1d2e?style=flat-square&logo=sqlite&logoColor=white)](docs/DEPLOYMENT.md)
[![Works with any agent](https://img.shields.io/badge/works_with-any_agent-6554c0?style=flat-square)](#-connect-your-agents)

<a href="docs/images/demo.mp4"><img src="docs/images/demo.gif" width="100%" alt="TaskForge demo: a plan is approved, One Above All hands out the tasks, an agent builds, a question is answered in the Needs you inbox, a second agent reviews and the fix is escalated, before and after captures prove the change, the merge is authorized and completed, and the next phase starts"></a>

<sub>The real app, sped up, with a demo project, scripted agents, and a simulated GitHub · <a href="docs/images/demo.mp4">Watch in full quality</a></sub>

</div>

<br>

## 🌀 Agents can write code. Shipping it is still manual

- 🔀 **You are the dispatcher.** Five terminals open, and you copy work between them.
- 🙋 **Blockers are silent.** An agent asked a question an hour ago. Nobody saw it.
- 🤷 **"Done" has no proof.** The tests pass. Does the button work?
- 🔁 **Fixes go in circles.** The same model fails the same review again.

TaskForge turns those sessions into a production line, with one board for people and agents.

## 🏭 The production line

| Station | Today | Run by |
| :-- | :-- | :-- |
| 📝 **Plan** | Agents propose, 🙋 you approve | [Smithy](docs/SMITHY.md) |
| 📦 **Dispatch** | 🟢 Automatic within the active phase | [One Above All](docs/ONE_ABOVE_ALL.md) |
| 🔨 **Build, review, fix** | 🟢 Automatic. Agents ask when they are stuck | [Smithy](docs/SMITHY.md) (beta) |
| 🛟 **Recover** from provider limits, failed checks, and merge conflicts | 🟢 Automatic, [up to a fixed cap](docs/AGENT_DELIVERY.md#automatic-recovery) | TaskForge, Smithy, and Merge Worker |
| ✅ **Authorize the merge** | 🙋 You | |
| 🔀 **Merge** | 🟢 Automatic once you authorize it | [Merge Worker](apps/merge-worker/README.md) |
| 🏁 **Close the task** | 🟢 Automatic once GitHub confirms the merge | [Delivery Monitor](docs/DELIVERY_MONITOR_RUNBOOK.md) |
| ⏭️ **Start the next phase** | 🙋 You | |

Each service is optional. Start with the board and a copied prompt, then automate one station at a time.

### The road to full autonomy

Two steps still always need a person: authorizing a merge and starting the next phase. We plan to let you hand those over too:

- **Merge by policy.** You set the required checks, reviewers, protected paths, and budgets. Work that passes ships without a click.
- **Continuous phases.** The next phase starts when the last one is finished.

You would still set the rules and handle the exceptions. Neither is available yet.

## 📸 Take a look

<table>
<tr>
<td colspan="2"><img src="docs/images/board.png" width="100%" alt="A board managed by One Above All, with tasks from Backlog to Done"><br><sub>🗂️ <b>The factory floor.</b> One Above All moves the active phase across the board.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/images/inbox.png" width="100%" alt="Needs you inbox with an agent question, a plan, a merge decision, and a finished phase"><br><sub>📥 <b>Needs you.</b> Everything waiting on you, in one place.</sub></td>
<td width="50%" valign="top"><img src="docs/images/agents.png" width="100%" alt="Agent runs on a task, with a fix escalated to a stronger agent"><br><sub>🧠 <b>Agent runs.</b> Live progress, controls, and why a fix escalated.</sub></td>
</tr>
<tr>
<td valign="top"><img src="docs/images/visual-proof.png" width="100%" alt="A task's visual proof section showing before and after captures"><br><sub>🎬 <b>Visual proof.</b> Before and after, tied to the exact commit.</sub></td>
<td valign="top"><img src="docs/images/merge.png" width="100%" alt="Merge approval with passing checks, an agent review, and an Authorize merge button"><br><sub>✅ <b>Merge approval.</b> Checks and review first, then your decision.</sub></td>
</tr>
<tr>
<td valign="top"><img src="docs/images/dashboard.png" width="100%" alt="Project dashboard with agent usage, cost, and a comparison of agents"><br><sub>📊 <b>Dashboards.</b> What agents cost and how well they do.</sub></td>
<td valign="top"><img src="docs/images/mobile.png" width="100%" alt="The board, inbox, and a task on three phone screens"><br><sub>📱 <b>On your phone.</b> Add it to your home screen and answer from anywhere you can reach it.</sub></td>
</tr>
</table>

## 🧰 What's inside

| | |
| :-- | :-- |
| 🗂️ **Plan** | Board and list views, phases with goals, dependencies, subtasks, agent-written plans, tags, attachments, and `⌘K` search |
| 📦 **Dispatch** | One Above All, routing by skill, automation rules, workflows with up to 14 statuses, and warnings when tasks are likely to touch the same files |
| 🔨 **Build** | Sandboxed Git worktrees, managed clones, live logs, stalled-agent detection, and controls to pause, reassign, or take over |
| 🔍 **Verify** | Independent review, findings, fix escalation, CI checks, visual proof, and evidence tied to the commit |
| 🔀 **Merge** | Ordered merge queue, GitHub merge queue support, protected paths, change limits, and GitHub review comments sent back to the agent as fixes |
| 🙋 **Stay in charge** | One **Needs you** inbox, optional [Telegram alerts](docs/DEPLOYMENT.md#telegram-alerts), and a summary when a phase is finished |
| 💸 **Control cost** | Token, cost, and runtime tracking, budgets that warn, pause, or block, and a comparison of agents and models |
| 🔗 **Integrate** | API, [MCP server](docs/MCP.md), and read-only access for other services |
| 🛟 **Operate** | [Daily backups](docs/DEPLOYMENT.md#daily-backups) and restore, project archive, agent health, and [people and invites](docs/DEPLOYMENT.md#people-and-passwords) |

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

| | 💬 Send to AI | 🔌 API or MCP | ⚒️ Smithy (beta) |
| :-- | :-- | :-- | :-- |
| **Best for** | Trying it out | Your own agents and scripts | Running the factory |
| **How it works** | Copy a ready-made prompt from any task | Agents claim and update tasks with a token | Runs Claude, Codex, Cursor, or your own command when a task is ready |
| **Setup** | None | Create an agent in **Settings > Agents**, then use the [API](docs/API.md) or [MCP server](docs/MCP.md) | [Smithy guide](docs/SMITHY.md) |

### Add the services

TaskForge never runs agent commands itself. Each service is a separate process with its own credentials. Add them in this order:

| Service | What it does | Start it |
| :-- | :-- | :-- |
| ⚒️ [Smithy](docs/SMITHY.md) | Runs your agents in sandboxed worktrees | `npm run dev:agents` |
| 🧭 [One Above All](docs/ONE_ABOVE_ALL.md) | Hands out the active phase between your implementer and reviewer | `npm run dev:manager` |
| 🔀 [Merge Worker](apps/merge-worker/README.md) | Reports CI checks and merges what you authorize | `npm run dev:merge-worker` |
| 🏁 [Delivery Monitor](docs/DELIVERY_MONITOR_RUNBOOK.md) | Closes tasks when GitHub confirms the merge | `npm run dev:delivery-monitor` |

Configure each one from its guide before you start it.

## 🧾 Good to know

- 💸 **Free and open source.** MIT licensed.
- 🔌 **Provider-agnostic.** Bring any agent that can run a command or call an API.
- 🔒 **Your data stays yours.** Self-hosted. Tasks and evidence live in your own SQLite or MySQL database.
- 🛡️ **Safe by design.** Hashed, revocable tokens, sandboxed runs, and redacted logs.
- 🧪 **Before production.** Read the [deployment guide](docs/DEPLOYMENT.md) to self-host with Docker or set secrets, TLS, and MySQL.

## 🤝 Contributing

Issues, docs, tests, and code are welcome. Start with the [development guide](docs/DEVELOPMENT.md), and run these before opening a pull request:

```bash
npm run typecheck && npm run build && npm test
```

<br>

<div align="center">

[Development](docs/DEVELOPMENT.md) · [Deployment](docs/DEPLOYMENT.md) · [Agent delivery](docs/AGENT_DELIVERY.md) · [Smithy](docs/SMITHY.md) · [One Above All](docs/ONE_ABOVE_ALL.md) · [API](docs/API.md) · [MCP server](docs/MCP.md) · [Delivery Monitor](docs/DELIVERY_MONITOR_RUNBOOK.md) · [Merge Worker](apps/merge-worker/README.md) · [Agent guide](AGENTS.md) · [MIT License](LICENSE)

</div>
