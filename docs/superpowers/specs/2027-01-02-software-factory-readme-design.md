# Software Factory README: design

Status: approved 2027-01-02. Size: small project: documentation, README media, and a capture script.

## Intent

TaskForge is becoming a software factory: work goes in as a phase and comes out as merged code. The goal is for that line to run fully autonomously. The README still describes a project manager and misses much of what shipped recently.

## Goals

- Say "software factory" first, and state full autonomy as the goal.
- Show which steps run by themselves today and which still need a person.
- Cover what has shipped on `main` (0.1.85).
- Get a new reader to the running demo quickly.
- Replace the README screenshots and demo video, and make them repeatable.

## Non-goals

- No change to the merge gate, code, UI text, or the TaskForge name.
- No change to the separate Hebrew story video in `video/`.
- No dates for planned work, and no mention of features in open pull requests.

## Anti-goal

A reader must never think TaskForge merges without a person today.

## Approaches

1. **Factory first, with an autonomy roadmap. Chosen.** Ambitious and accurate; the table needs updating as steps become automatic.
2. Claim full autonomy now. Punchier, but untrue: a person authorizes every merge.
3. Keep the page and add a Vision section. Least work, but still reads as a project manager.

## README structure

1. **Header:** "The open-source software factory", the goal in one sentence, badges, new demo.
2. **The problem:** the current list, shortened.
3. **The production line:** the table below.
4. **The road to full autonomy:** what is left, marked as planned.
5. **Screenshots:** the new set below.
6. **What's inside:** updated feature table. The "Recently added" list is removed because it goes stale.
7. **Get started:** demo, Docker, and other devices, unchanged.
8. **Connect your agents:** Send to AI, API and MCP, Smithy, then a table of the four optional services with a guide for each.
9. **Good to know, Contributing, footer links.**

### The production line

| Station | Today | Run by |
| :-- | :-- | :-- |
| Plan | Agents propose, you approve | Smithy |
| Dispatch | Automatic within the active phase | One Above All |
| Build, review, fix | Automatic | Smithy (beta) |
| Recover from provider limits, failed checks, and conflicts | Automatic, up to a fixed cap | TaskForge, Smithy, Merge Worker |
| Authorize the merge | You | |
| Merge | Automatic once authorized, in order, on an up-to-date branch | Merge Worker |
| Start the next phase | You | |

### The road to full autonomy

Planned: merging under a policy the owner sets (required checks, reviewers, protected paths, budgets), and starting the next phase without a click. People would still set the policy and handle exceptions.

### Newly covered features

Merge Worker and merge queues, automatic recovery, protected paths and change limits, GitHub review feedback, stalled-agent detection, warnings for overlapping file scopes, managed clones and worktree setup, phone layout and home-screen install.

## Screenshots and demo

The current media dates from 2026-12-11 and shows the older UI. The script that made it was never committed.

**Capture script.** `scripts/readme-media/`, run with `npm run media:readme`. It starts the real app on a temporary demo database, drives it with Playwright, and writes every file in `docs/images/`. Scripted agents and a simulated GitHub stand in for real ones, and the README caption says so. No real accounts, projects, or tokens are used. It needs `ffmpeg` and is not part of CI.

**Screenshots** (1360x800, same style as today):

| File | Shows |
| :-- | :-- |
| `board.png` | A phase in motion, with "Managed by One Above All: Running" |
| `inbox.png` | Needs you, with a question, a plan to approve, and a finished phase |
| `agents.png` | Agent runs, with a fix escalated to a stronger agent |
| `visual-proof.png` | Before and after captures |
| `merge.png` (new) | Merge approval: checks, review, and your authorization |
| `dashboard.png` | Progress, cost, and agent performance |
| `mobile.png` (new) | The board and a task on a phone |

**Demo** (`demo.mp4` and `demo.gif`, 54 seconds, 1360x872, silent, captioned like the current one):

1. **Plan:** an agent proposes a breakdown and you approve it.
2. **Dispatch:** One Above All starts the phase and cards move by themselves.
3. **Build:** live agent progress.
4. **Answer:** a question lands in Needs you.
5. **Review:** a second agent finds a problem and the fix escalates.
6. **Prove:** before and after captures.
7. **Merge:** you authorize, and the Merge Worker finishes.
8. **Next phase:** the finished-phase summary, with your click to start the next one.

The GIF stays under 5 MB.

## Moved content

- All Smithy setup moves to a new `docs/SMITHY.md`, including the worktree section now below the README footer. Instructions are regrouped under headings, and none are dropped.
- The Delivery Monitor section merges into `docs/DELIVERY_MONITOR_RUNBOOK.md`.
- `docs/ONE_ABOVE_ALL.md` links to the new Smithy guide.
- `docs/` is in `.gitignore`, so new files there need `git add -f`.

## Calls made by the writer

- "Fully autonomous" includes merging and starting phases.
- The root version is bumped in `package.json` and `package-lock.json`, as pull requests require.
- Proposed GitHub description, for the owner to apply: "Open-source software factory: AI agents plan, build, review, and prove your work on one board. Self-hosted, works with any agent."

## Checks

Every screenshot and a contact sheet of the demo are checked by eye, and no private data appears in them. Every link and anchor resolves, every command and setting matches the code on `main`, no Smithy instruction is lost in the move, and typecheck, build, and tests pass.
