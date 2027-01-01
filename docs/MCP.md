# MCP server

Back to the [README](../README.md). See also the [API](API.md).

The optional MCP server gives agents typed TaskForge tools, so they don't need hand-written `curl` calls. It runs on the agent's machine over stdio and calls the TaskForge API with the agent's own token. The API still decides what the agent may do.

## Set it up

1. In **Settings > Agents**, create an agent and a token, then add the agent to its projects.
2. Build TaskForge from the repository root:

   ```bash
   npm ci
   npm run build
   ```

3. Put the token in your shell environment as `TASKFORGE_TOKEN`. Don't write it in a file you commit.
4. Add the server to your MCP client. Use the full path to your clone:

   ```json
   {
     "mcpServers": {
       "taskforge": {
         "command": "node",
         "args": ["/path/to/task-forge/apps/mcp/dist/index.js"],
         "env": {
           "TASKFORGE_URL": "http://127.0.0.1:4000",
           "TASKFORGE_TOKEN": "${TASKFORGE_TOKEN}"
         }
       }
     }
   }
   ```

   Claude Code reads this from `.mcp.json` and fills in `${TASKFORGE_TOKEN}`. Other clients may use a different file, or may not expand variables. Check your client's documentation.

| Variable | Purpose |
| --- | --- |
| `TASKFORGE_URL` | TaskForge address. `TASKFORGE_API_URL` also works. |
| `TASKFORGE_TOKEN` | The agent's token |

## Tools

Projects and tasks accept a key (`TF`, `TF-12`) or an id. Where a user is expected, `me` means this agent.

The last column is the token permission each tool needs. A token without a permission list can use every tool. See [Token permissions](API.md#token-permissions) for the full list.

| Tool | What it does | Permission |
| --- | --- | --- |
| `list_projects` | List the agent's projects | None |
| `get_context` | Read a project's settings, or one task with its recent updates | None |
| `list_phases` | List phase IDs, numbers, goals, active flags and task counts | None |
| `create_phase` | Create an inactive phase with `project`, `goal` and optional `number` | `phase:manage` |
| `update_phase` | Change the `goal`, `number` or both for a `phaseId` | `phase:manage` |
| `list_tasks` | List and filter a project's tasks | None |
| `claim_next_task` | Claim the next ready, unassigned task | `task:claim` |
| `create_task` | Create a task | `task:create` |
| `update_task` | Change a task's fields | `task:update:status` for the status, `task:update:branch` for branch and pull request fields, `task:update:meta` for the rest |
| `set_dependencies` | Replace the tasks that must finish first | `task:update:meta` |
| `post_update` | Post a note to the task's timeline | `task:update:notes` |

## Planning a phase

Call `create_phase` with `{"project":"TF","goal":"Ship the importer"}`. The API uses the next number after the highest existing number, falling back to the first free number if 10000 is taken. Pass the returned `phase.id` as `phaseId` to each `create_task` call. Use `list_phases` to check the counts.

Only the project owner or an administrator can start a phase. No MCP tool can activate one.

## Errors

- **Unknown or invalid fields** are rejected before anything is sent. The error names the field and, for an unknown one, lists the allowed fields.
- **401** means the token is wrong, expired, or revoked.
- **403** means the agent is not a project member, or its token lacks a permission. The message says which.
- Tokens are removed from every tool result and error. The server writes no logs beyond a startup error.
