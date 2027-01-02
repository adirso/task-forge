# One Above All

One Above All is an optional service that runs a project's active phase for you. It starts Backlog tasks, hands them between your implementer and reviewer, and asks you when something needs a decision. Back to the [README](../README.md).

It follows fixed rules. It uses no AI, runs no provider commands, and needs no provider credentials: your agents still do the work through [Smithy](../README.md#-connect-your-agents) or another runner.

## Set it up

You need two agents that already receive work through a webhook, one to implement and one to review.

1. In **Settings > Agents**, create a third agent, for example "One Above All", and issue an API token for it. This is the **manager**: the identity the service signs in with. It needs no webhook.
2. Add all three agents to the project.
3. In project settings, turn on the agent workflow, then **Let One Above All run the active phase**. Choose the manager, implementer, and reviewer, and how many tasks may be in progress at once.
4. Give the service its token:

   ```bash
   cp apps/one-above-all/.env.example apps/one-above-all/.env
   ```

   Open the new file and set `ONE_ABOVE_ALL_TOKEN`. Git ignores it.
5. Start the service in its own terminal:

   ```bash
   npm run dev:manager
   ```

The project header should show **Managed by One Above All: Running** within a few seconds. **Work starts right away**, so first move anything you are not ready for out of the active phase, or to Refining.

One process serves every project that selects its agent as manager. It stores nothing, so you can restart it at any time. It is not part of the Docker image; run it from a checkout and point `TASKFORGE_API_URL` at your server.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ONE_ABOVE_ALL_TOKEN` | Required | API token of the manager agent |
| `TASKFORGE_API_URL` | `http://127.0.0.1:4000` | Where TaskForge runs |
| `ONE_ABOVE_ALL_POLL_INTERVAL_MS` | `10000` | How often to check for work, from 1000 to 30000 |

To run a single check, use `npm run dev -w @taskforge/one-above-all -- --once`.

A token issued in Settings can do everything the agent can. To limit it, issue one through the API with only the `task:orchestrate` permission. See [token permissions](API.md#token-permissions).

### What the settings need

- Three different agents, all members of the project. The implementer and reviewer need a webhook URL.
- Different statuses for the implementation queue, review handoff, fix needed, and re-review.
- One required reviewer, and a review policy that allows the chosen one.
- A reviewer who is not also the [fix escalation](AGENT_DELIVERY.md#fix-escalation) agent.

You cannot remove these agents from the project while they are selected. Copying a project leaves One Above All off in the copy.

## What it does

It works only on tasks in the **active phase**. Without an active phase it does nothing.

| Task | Goes to |
| --- | --- |
| In Backlog, unassigned, and not blocked | The implementer, and moves to the implementation queue |
| In the implementation queue, unassigned, and not blocked | The implementer, before Backlog tasks |
| Ready for review | The reviewer |
| Needs a fix | The agent that implemented it |
| Ready for re-review | The agent that reviewed it |

If the agent that did the earlier step can no longer take the task, the project's implementer or reviewer gets it.

- New tasks start by priority, then board order, while fewer than the chosen number are in progress. A stuck task keeps its place; a task awaiting merge does not.
- The next step starts only after the previous run has ended.
- Agents that are paused, offline, or at capacity get no new work.
- It stops at Approved. **You still approve merges.**

### Keep a task to yourself

People always win. Assign the task to a person, leave it in Refining, or move it to another phase. Every other Backlog task in the active phase starts sooner or later.

You can still edit managed tasks, but changing a status or assignee can interrupt the work, so TaskForge shows a notice on them.

### Automation rules

Rules that assign tasks still run. Turn off old routing rules in managed projects, or they may compete with One Above All.

## When it needs you

Requests appear in **Needs you**, on the task, and in Telegram if you connected it.

| What happened | What it does |
| --- | --- |
| A run failed and has attempts left | Retries after 1 minute, then after 5 |
| A run failed and has no attempts left | Stops and alerts you |
| A provider limit was reached | Nothing: TaskForge [waits or moves the run](AGENT_DELIVERY.md#automatic-recovery) by itself |
| The agent did not start within 10 minutes | Stops and alerts you |
| A run ended, but the status did not change within 5 minutes | Stops and alerts you |
| TaskForge refused the next step for 15 minutes, for example over a spent budget | Stops and alerts you |
| The agent was unavailable for 15 minutes | Alerts you, and continues by itself when the agent is back |
| The task used all its agent runs | Asks you for more |

After an alert, fix the cause and choose **Let One Above All continue**. Changing the task's status or assignee also clears it.

**Agent runs.** Each task has 6 agent runs. Implementation, review, fix, and re-review use one each; retries use none. When they run out, choose **Allow more runs** (1 to 10) or **Stop here**. You can still allow more later from the task. Only the project owner or an administrator can answer, never an agent.

**A finished phase.** When every task in the active phase is Done or Cancelled, **Needs you** shows a summary with a button to start the next phase. One Above All never starts a phase itself. Once you start one, its Backlog tasks go to your agents right away.

## Troubleshooting

| You see | Try this |
| --- | --- |
| **Not connected** | The service has not contacted TaskForge for a minute. Check that it is running and that its token belongs to the chosen manager. |
| **Running**, but nothing starts | Check that a phase is active, that its tasks are unassigned and not blocked, and that other tasks do not fill the limit. |
| "did not start within 10 minutes" | Check that Smithy is running and the agent's webhook URL is right, then let it continue. |
| "the task's status did not change" | The agent finished without moving the task. Read its log on the task's **Agents** tab. |

The service writes what it does to its terminal, with credentials removed. Every hand-over is also in the task's activity.
