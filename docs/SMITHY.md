# Smithy

Smithy (beta) is TaskForge's optional runner. Back to the [README](../README.md).

Smithy is a separate process that runs agent commands in sandboxed Git worktrees. TaskForge itself never runs them.

## Set it up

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

Leave a task's branch empty unless that branch already exists; the agent creates one.

## Repositories and Git access

The **Local Smithy repository path** is optional. If set, Smithy uses that checkout. Otherwise it clones the project’s HTTPS, ssh:// or scp-style URL (`git@host:owner/repo.git`) using the Smithy machine’s existing Git credentials. Verify that the service account can run `git ls-remote` without a prompt and trusts the SSH host. Keep credentials out of URLs. The provider’s `repo` is used only when both project settings are empty.

Set `SMITHY_CLONE_ROOT` to a private local directory (default `./data/clones` relative to Smithy). Each project and URL gets its own clone. Smithy fetches before creating a worktree, uses the remote default for unbranched tasks and preserves existing worktrees on retry. On first use Smithy checks access with `git ls-remote` before cloning. Each remote operation times out after two minutes. Failures report a category and a fix hint without Git output. Changing the URL leaves the previous clone on disk for recovery.

For private GitHub repositories, use `git@github.com:owner/repo.git` and configure SSH access and trusted host keys for the Smithy service account. Smithy clones and fetches on the host. For private HTTPS clones, first configure a host credential helper (for example, run `gh auth login` and `gh auth setup-git` as that account). The clone must succeed before local settings can apply.

For agent pushes, sign in with GitHub CLI and set `SMITHY_GIT_PUSH_CREDENTIAL_HELPER='!/path/to/gh auth git-credential'` in Smithy’s `.env` using the absolute path from `command -v gh`. Restart Smithy. The helper must be executable and authenticated from the sandbox. Keep tokens out of the setting because the command is stored in local Git config. Smithy sets an HTTPS push URL for GitHub SSH clones and a host-specific helper for HTTPS access. HTTPS origins keep their push URL. Existing managed clones are updated on next use. The sandbox needs no access to `~/.ssh`, keeping private keys on the host.

## Sandbox and sign-ins

The sandbox blocks network access by default. Grant what your agent needs with `SMITHY_SANDBOX_POLICY` in [`.env.example`](../apps/smithy/.env.example).

On macOS, this policy lets Claude Code sign in and reach the network. Put it on one line in `.env.smithy` and replace `501` with the output of `id -u`:

```dotenv
SMITHY_SANDBOX_POLICY={"networkAllow":["*"],"readPaths":["~/.local","~/.claude","~/.claude.json","~/Library/Keychains","~/.config/gh","~/.gitconfig","/opt/homebrew","/Applications/Xcode.app"],"writePaths":["/private/tmp/claude-501"]}
```

It gives the agent full network access and lets it read your Claude and GitHub sign-ins, so assign it only tasks you trust. Keep `~/.claude` out of `writePaths`: an agent that can edit it can change settings that run outside the sandbox.

### Screenshots on macOS

To let agents take screenshots of UI changes on macOS, run `npx playwright install chromium`, then turn on `browser` with the `configure` command from [Set it up](#set-it-up) (or add `"browser":true` to the policy) and restart Smithy. This lets everything the agent runs use Chromium's own Mach service and the macOS power-management client, and read the Playwright browsers folder. The limits on files it can write and hosts it can reach stay the same. Check the result under `browser` at `http://127.0.0.1:4500/health/providers`. Linux does not support this yet: runs stop with an error while it is on.

## Planning

For **Plan with agent**, Smithy stages only Claude account and onboarding metadata and uses the access token from an allowed credentials file or macOS Keychain. Claude planning uses `--strict-mcp-config`. Codex planning uses `--disable apps --disable plugins` to block access to connected services such as GitHub. For API-key authentication with `codex exec`, set `CODEX_API_KEY` in the runner environment and include it in `environmentAllow`. Smithy reads `auth.json` from the runner’s `CODEX_HOME` (default `~/.codex`). Allow that file or its directory in `readPaths` or `writePaths`. Each plan gets a mode-0700 home under `SMITHY_PLANNING_ROOT` (default `~/.smithy/planning`). Use a private, runner-owned directory outside system temp and the target repository. Smithy sets `TMPDIR`, `TMP`, `TEMP` and `CLAUDE_CODE_TMPDIR` to `<home>/tmp` so `<home>/.codex` stays outside the temporary directory. The home is the only writable directory. Smithy removes it after success or failure. Smithy withholds refresh tokens. Codex access tokens with a future `exp` remain usable regardless of `last_refresh` age. Only tokens without `exp` require a refresh within eight days. Renew expired logins outside planning. Cursor planning requires `CURSOR_API_KEY` in the runner environment and in `environmentAllow`. Saved Cursor logins are unsupported. Keep publishing credentials out of the repository and runtime directories.

On macOS, network-enabled planning allows outbound connections to the DNS resolver socket `/private/var/run/mDNSResponder` (already covered by wildcard outbound access) and lookup of `com.apple.trustd` for certificate verification. The existing system reads include `/private/etc` for resolver and SSL configuration and `/System` for system frameworks and trust data. Planning limits shared Library reads to `/Library/Frameworks` and `/Library/Apple/System/Library` for runtime dependencies, plus `/Library/Developer/CommandLineTools` for the system Git and Python shims. Codex needs the `com.apple.SecurityServer` Mach lookup for HTTPS certificate trust evaluation. This lookup does not grant file access to `~/Library/Keychains` or `/Library/Keychains`. Only the disposable home is writable.

## Stalled agents

The task’s Agents panel shows how long the provider has been quiet. Smithy counts nonblank standard output and item starts, updates and completions, ignoring lease renewals, diagnostic stderr, usage reports and keepalives. Set `inactivityMs` on a provider in `SMITHY_PROVIDERS` to choose a limit in milliseconds. Zero disables it. Streaming `codex exec --json` commands default to 10 minutes. While a streamed command is running, the inactivity timer pauses until completion. The runtime limit still applies. Other commands default to disabled so providers can return a single final JSON result.

Smithy warns in the run log at 80% of the limit. New activity resets the timer. For Codex JSON events, four consecutive identical command results or failures trigger a warning and six stop the attempt. Both limits use the usual failure, retry and escalation rules.

## Worktree setup

Set `SMITHY_WORKTREE_SETUP` in Smithy's environment. Omit it to keep the default checkout behavior.

```dotenv
SMITHY_WORKTREE_SETUP={"copyIgnored":["node_modules","apps/mcp/node_modules"],"commands":["npm run build"],"networkAllow":[],"disposableIgnored":["apps/api/dist","apps/web/dist","apps/mcp/dist","apps/merge-worker/dist","packages/contracts/dist"],"cleanup":true}
```

Smithy seeds missing ignored folders from the base clone using copy-on-write when available. Only list disposable, secret-free caches. Smithy filters common credential names, dotenv files and external links. It cannot identify arbitrary secrets embedded in cache content. Relative workspace links must resolve inside both checkouts. List each workspace’s nested node_modules separately. TaskForge’s MCP workspace needs its own zod version. npm root and workspace version bumps rerun commands but preserve cache compatibility. When dependencies differ or an existing cache is unverified, Smithy skips copying and leaves existing folders in place. Copy-only setup fails in that case. The build-only example assumes matching dependencies. For branches that change dependencies, configure an install command before the build to refresh them.

Commands run in order without a shell before the provider starts. A successful setup is reused until the configuration or a dependency lockfile changes. Failed commands stop the run and retry on the next attempt. For fresh installs use `"commands":["npm ci"]` with setup-only `"networkAllow":["*"]` and omit `node_modules` from the copy list. This permits unrestricted outbound access for install scripts. The provider keeps its own network policy. Setup requires a sandbox even when provider sandboxing is disabled, gets a temporary home and no inherited credentials, and can read the checkout. Keep credentials out of the worktree.

Setup has its own `readPaths` and never inherits provider read grants. For Homebrew Node, add `"readPaths":["/opt/homebrew/opt","/opt/homebrew/Cellar"]` if its shared libraries need access. Prefer narrower library paths where possible. Every install script can read these directories, so exclude credentials.

With `cleanup` enabled, a matching DONE webhook triggers non-forced removal only when a remote-tracking ref contains HEAD and the checkout is clean apart from declared ignored caches. Declare additional disposable build directories in `disposableIgnored` (include `node_modules` for npm ci). Other ignored files prevent removal.
