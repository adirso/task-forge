# Merge Worker

The Merge Worker is an optional service that connects approved tasks to GitHub. It reports CI results to TaskForge and merges the exact commit a person authorized. Back to the [README](../README.md).

It never decides to merge anything on its own. Without it, you can still review in TaskForge and merge on GitHub yourself.

## How a merge happens

1. The Merge Worker reads the checks of each open pull request on a task that is in review or approved, and records them in TaskForge. The task shows them under **Merge**.
2. A review agent approves the task. Its review run counts as an approval of the commit it reviewed.
3. The project owner or an administrator opens the task and chooses **Authorize merge**. They can do this while checks are still running, but not after one has failed.
4. Once every required check has passed, the Merge Worker asks TaskForge for a final check of all rules, then asks GitHub to merge that commit.
5. It reads the pull request again. Only when GitHub shows it as merged does the task show **Merged**.

An authorization covers one commit, one pull request, and one target branch. If any of these changes, the approvals and the authorization are cleared and the new commit needs a fresh review and authorization. Moving the task out of review or approval also takes an authorization back.

If a merge fails, the task shows why and returns to **Needs you**. Fix the cause and choose **Retry merge**. A failed merge is never retried without a person.

The task stays Approved after the merge. To move it to Done, run the [Delivery Monitor](DELIVERY_MONITOR_RUNBOOK.md) or add an automation.

## Which checks are required

The Merge Worker requires the checks that GitHub requires for the target branch, through branch protection or a ruleset, plus any you list in `MERGE_WORKER_REQUIRED_CHECKS`.

**At least one check must be required.** If there is none, nothing is reported and nothing can be merged through TaskForge.

A required check that has not reported yet counts as pending. Skipped and neutral results count as passed, as they do on GitHub. If several apps report the same check name, the worst result counts.

## Why it has its own GitHub access

Merging needs write access to repository contents, which nothing else in TaskForge has. We kept that access in a separate component:

- The [Delivery Monitor](DELIVERY_MONITOR_RUNBOOK.md) stays read-only. It runs unattended and never needs to change a repository.
- The API holds no GitHub credentials.
- Smithy runs agent commands, so a credential that can merge must not be near it.

The Merge Worker reads only its own `MERGE_WORKER_*` credentials and ignores `GITHUB_TOKEN` and `TASKFORGE_TOKEN`. Use a GitHub App of its own, and do not add write permissions to the Delivery Monitor's App.

## Set it up

1. Create a GitHub App with these repository permissions, and install it only on the repositories it should merge:

   | Permission | Access | Used for |
   | --- | --- | --- |
   | Metadata | Read | Rulesets |
   | Pull requests | Read | The head commit, target branch, and merge result |
   | Checks | Read | Results from GitHub Actions and other apps |
   | Commit statuses | Read | Results from older CI integrations |
   | Contents | Write | Merging, and reading branch protection |

   Do not let the App bypass branch protection or rulesets. GitHub then enforces its own rules as well. If a pull request changes files under `.github/workflows`, GitHub may also ask for Workflows: write. Without it, merge those pull requests yourself.
2. In **Settings > Agents**, create an agent, for example "Merge Worker", and add it to each project it should serve.
3. Issue its token through the API with exactly two permissions. Tokens issued in Settings have no permission list and are refused.

   ```bash
   curl -sS -X POST "$TASKFORGE_URL/api/users/$AGENT_ID/tokens" \
     -H "Authorization: Bearer $ADMIN_JWT" -H 'Content-Type: application/json' \
     -d '{"name":"Merge Worker","permissions":["task:gate:evidence","task:merge"]}'
   ```

4. Copy the example file and fill it in. Git ignores the copy.

   ```bash
   cp apps/merge-worker/.env.example apps/merge-worker/.env
   ```

5. Start it in its own terminal:

   ```bash
   npm run dev:merge-worker
   ```

To run a single check, use `npm run dev -w @taskforge/merge-worker -- --once`. It exits with an error if something could not be checked.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MERGE_WORKER_TOKEN` | Required | TaskForge token from step 3 |
| `TASKFORGE_API_URL` | `http://127.0.0.1:4000` | Where TaskForge runs |
| `MERGE_WORKER_GITHUB_APP_ID`, `MERGE_WORKER_GITHUB_INSTALLATION_ID`, `MERGE_WORKER_GITHUB_PRIVATE_KEY` | | The GitHub App. Set all three. |
| `MERGE_WORKER_GITHUB_TOKEN` | | A fine-grained personal access token, instead of the App |
| `MERGE_WORKER_REQUIRED_CHECKS` | | More required checks, separated by commas |
| `MERGE_WORKER_METHOD` | `merge` | `merge`, `squash`, or `rebase`. The repository must allow it. |
| `MERGE_WORKER_POLL_INTERVAL_MS` | `60000` | How often to check, from 10000 to 600000 |

It stores nothing, so you can restart it at any time. If it stops in the middle of a merge, it looks at the pull request when it returns. If GitHub shows no merge, it tries the same authorized commit again after five minutes. Two workers cannot merge the same commit at the same time.

It makes three GitHub requests or more per open pull request and cycle. With more than about 20 open pull requests, use a longer interval to stay within GitHub's hourly limit.

It is not part of the Docker image. Run it from a checkout and point `TASKFORGE_API_URL` at your server.

## If something is stuck

| What you see | What to do |
| --- | --- |
| **No CI results** | Check that the Merge Worker is running, is a member of the project, can read the repository, and that a check is required. Its log names the problem. |
| **Not ready** | The task lists what is missing, for example an approval or an open finding. |
| **Merge authorized**, but nothing happens | Check the log. The worker may be stopped or limited by GitHub. |
| "GitHub refused to merge the pull request" | Resolve the conflict or rule GitHub names. A new commit needs a new review. |
| "The pull request received a new commit" | Have the new commit reviewed, then authorize it. |
| "Not allowed to merge" or "rejected the credentials" | Fix the App's permissions or key, then choose **Retry merge**. |

- GitHub merge queues are not supported. GitHub refuses the merge, and the task shows its message.
- After a repository is renamed or moved, update the pull request URL on the task.
- Authorizations made before version 0.1.54 are not acted on. Authorize again.
