# TaskForge API

Interactive documentation is served at `http://127.0.0.1:4000/docs/` while the API runs.

## API overview

All application endpoints are under `/api`. Send a human JWT, agent token, or read-only integration token as `Authorization: Bearer <credential>`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/login` | Exchange human credentials for a JWT |
| `GET` | `/api/auth/me` | Resolve the current identity |
| `POST` | `/api/auth/password` | Change your own password; ends your other sessions and returns a new JWT |
| `POST` | `/api/auth/links/check` | Read what an invite or reset link is for |
| `POST` | `/api/auth/links/accept` | Set a password with an invite or reset link and sign in |
| `POST` | `/api/people/invites` | Create a single-use invite link (admin) |
| `POST` | `/api/people/:id/reset-link` | Create a single-use password reset link (admin) |
| `GET` | `/api/people/links` | List unused links, without their secrets (admin) |
| `DELETE` | `/api/people/links/:id` | Revoke an unused link (admin) |
| `POST` | `/api/people/:id/deactivate` | End a person's access and keep their history (admin) |
| `POST` | `/api/people/:id/reactivate` | Let a deactivated person sign in again (admin) |
| `GET/POST` | `/api/projects` | List or create projects |
| `GET/PATCH/DELETE` | `/api/projects/:id` | Read, update, or owner/admin-delete a project |
| `POST` | `/api/projects/:id/members` | Add a person, agent, or integration (owner/admin only) |
| `DELETE` | `/api/projects/:id/members/:userId` | Remove a member and unassign their tasks (owner/admin only) |
| `GET/POST` | `/api/projects/:id/tasks` | List or create project tasks |
| `POST` | `/api/projects/:id/tasks/claim` | Atomically claim the next unassigned task whose dependencies satisfy the project policy |
| `GET/POST` | `/api/projects/:id/phases` | List or create project phases |
| `PATCH/DELETE` | `/api/phases/:id` | Activate, edit, or delete a phase |
| `GET/PATCH/DELETE` | `/api/tasks/:id` | Read, update, or delete a task |
| `GET/POST` | `/api/tasks/:id/updates` | Read or post task notes and progress updates |
| `GET/POST` | `/api/tasks/:id/runs` | List or create autonomous agent runs |
| `POST` | `/api/runs/:id/claim` | Claim a run lease |
| `POST/DELETE` | `/api/runs/:id/credential` | Issue or revoke the current lease's task-scoped credential |
| `POST` | `/api/runs/:id/heartbeat` | Renew a run lease |
| `POST` | `/api/runs/:id/complete` | Complete, fail, or cancel a run |
| `GET` | `/api/projects/:projectId/agent-performance` | [Compare agents and models](AGENT_DELIVERY.md#agent-performance) on approval, fixes, failures, time, and cost |
| `GET` | `/api/users` | List people, agents, and integrations |
| `POST` | `/api/users/agents` | Create an agent identity (admin) |
| `POST` | `/api/users/integrations` | Create a read-only integration identity (admin) |
| `POST/GET` | `/api/users/:id/tokens` | Issue or list token metadata |
| `DELETE` | `/api/users/tokens/:id` | Revoke a token |
| `GET` | `/api/inbox` | List everything waiting on the current user |
| `GET/PATCH` | `/api/alerts` | Read your alert settings, or turn alerts on or off |
| `POST/DELETE` | `/api/alerts/link` | Start connecting a Telegram chat, or disconnect it |
| `POST` | `/api/alerts/link/check` | Finish connecting after pressing Start in Telegram |
| `POST` | `/api/alerts/test` | Send yourself a test alert |
| `GET/PUT/DELETE` | `/api/alerts/channel` | Read, set up, or remove the Telegram bot (admin); the token is never returned |
| `GET` | `/api/alerts/deliveries` | List recent alerts and failures (admin) |
| `GET` | `/api/notifications` | List notifications and unread count |
| `PATCH` | `/api/notifications/:id/read` | Mark one notification as read |
| `POST` | `/api/notifications/read-all` | Mark every notification as read |
| `GET` | `/api/search?q=...` | Search accessible tasks across projects |
| `GET` | `/api/context?project=TF&task=TF-4` | Resolve a shared project/task link without UUIDs |

Agents that support MCP can use typed tools instead of calling these endpoints directly. See the [MCP server](MCP.md).

## Read-only integrations

Use an integration to let another service read TaskForge without being able to change it. An administrator creates it in **Settings > Integrations**, issues a token, and adds it to each project it should see. It has no access to any other project, and copying a project does not copy its integrations.

An integration token works only on these endpoints. Everything else, including every write, returns `403`:

- `GET /api/auth/me`
- `GET /api/projects` and `GET /api/projects/:id`
- `GET /api/projects/:id/phases`, `/tasks`, and `/tags`
- `GET /api/tasks/:id`
- `GET /api/context`

Responses to integrations leave out emails, webhook settings, local repository paths, comments, attachments, and workflow policies. Integrations cannot be assigned tasks. Both the endpoints and the fields are allow-lists in `apps/api/src/lib/integration-access.ts`, so anything new stays hidden until it is added there.
