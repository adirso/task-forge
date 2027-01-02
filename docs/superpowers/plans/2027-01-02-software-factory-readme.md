# Software Factory README Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Present TaskForge as a software factory, with accurate docs and repeatable README media.

**Architecture:** One capture script runs the real app on a temporary demo database and drives it through the public API and Playwright. Smithy setup moves out of the README into its own guide. The README is then rewritten around the production line.

**Tech Stack:** Node.js 22, Playwright, ffmpeg, Markdown.

**Spec:** `docs/superpowers/specs/2027-01-02-software-factory-readme-design.md`

## Global Constraints

- Never say or show that TaskForge merges, or starts a phase, without a person today.
- Planned work has no dates. Features in open pull requests are not mentioned.
- Media uses demo data only. Screenshots are 1360x800, the demo is 1360x872, the GIF is under 5 MB.
- `docs/` is ignored by Git: add new files there with `git add -f`.
- Execution is native, in one session.

## Review Focus

- The capture script fails midway: servers stop and the temporary database is removed.
- Ports are already in use, or `ffmpeg` is missing: the script stops with a clear message before changing any image.
- An old link to the README's Smithy section: it still lands on a pointer to the new guide.
- A Smithy setting lost in the move: every `SMITHY_*` name in the old README exists in `docs/SMITHY.md`.
- A phone reader: tables and images stay readable.

### Task 1: Capture script and media

**Files:** create `scripts/readme-media/`; modify `package.json` (script `media:readme`), `docs/DEVELOPMENT.md` (command list); regenerate `docs/images/*`.

**Produces:** `board.png`, `inbox.png`, `agents.png`, `visual-proof.png`, `merge.png`, `dashboard.png`, `mobile.png`, `demo.mp4`, `demo.gif`.

- [ ] Stage the story through the API: managed project, agents, runs, question, plan, fix escalation, captures, gate evidence, finished phase.
- [ ] Capture screenshots, and look at each one.
- [ ] Record the eight captioned scenes, and look at a contact sheet.
- [ ] Check sizes with `sips` and `ffprobe`; check that no server or temporary folder is left behind.
- [ ] Commit.

### Task 2: Smithy guide and moved content

**Files:** create `docs/SMITHY.md`; modify `docs/DELIVERY_MONITOR_RUNBOOK.md`, `docs/ONE_ABOVE_ALL.md`.

- [ ] Move every Smithy instruction, regrouped under headings.
- [ ] Compare the setting names and code blocks in the old README with the new guide: none missing.
- [ ] Commit.

### Task 3: README

**Files:** modify `README.md`.

- [ ] Write the nine sections from the spec, keeping the `connect-your-agents` anchor.
- [ ] Check every relative link and anchor, and every `npm run` command.
- [ ] Render it at desktop and phone width and look at it.
- [ ] Commit.

### Task 4: Version and final checks

**Files:** modify `package.json`, `package-lock.json`.

- [ ] Bump the version above `origin/main`.
- [ ] Run `npm run typecheck && npm run build && npm test` and `npm run test:version`.
- [ ] Review the whole diff, then commit.
