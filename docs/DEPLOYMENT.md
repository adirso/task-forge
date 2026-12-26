# Configuration and deployment

Back to the [README](../README.md).

## Self-host with Docker

You need Git and Docker with Compose. Node.js is not required. One image runs the web app and the API, with SQLite by default.

### Start

```bash
git clone https://github.com/adirso/task-forge.git
cd task-forge
docker compose up -d --build --wait
```

The first start creates an administrator with a random password. Read it with:

```bash
docker compose exec taskforge cat /data/initial-admin-password
```

Open **http://127.0.0.1:8080** and sign in as `admin@taskforge.local`. Change the password in **Settings > Account**, then delete the file:

```bash
docker compose exec taskforge rm /data/initial-admin-password
```

If you forget the password and no other administrator can send you a reset link, set a new one from the command line:

```bash
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD
docker compose exec -e ADMIN_PASSWORD taskforge node apps/api/dist/db/bootstrap-admin.js
unset ADMIN_PASSWORD
```

The first command waits for you to type the password (at least 12 characters) and press Enter.

### Settings

Put these in a `.env` file next to `compose.yaml`, then run `docker compose up -d --wait`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `TASKFORGE_PORT` | `8080` | Port on this computer |
| `TASKFORGE_BIND` | `127.0.0.1` | Address that accepts connections. Keep the default behind a TLS proxy on the same computer |
| `TASKFORGE_ADMIN_EMAIL` | `admin@taskforge.local` | Email of the first administrator. Set it before the first start; password resets use it too |
| `TASKFORGE_TRUST_PROXY` | unset | Set to `uniquelocal` when a proxy on the same computer forwards requests, so login limits see real client addresses. Use it only with the default `TASKFORGE_BIND` |
| `TASKFORGE_WEBHOOK_ALLOWED_ORIGINS` | unset | Local webhook receivers, such as Smithy (see below) |
| `TASKFORGE_BACKUP_DIR` | unset | Folder on this computer for [daily backups](#daily-backups). Setting it turns them on |
| `TASKFORGE_BACKUP_KEEP` | `7` | How many daily backups to keep |
| `TASKFORGE_BACKUP_INCLUDE_SECRETS` | `false` | Set to `true` to include password hashes, tokens, and webhook secrets in daily backups |

The other variables on this page, such as `JWT_SECRET` and `DATABASE_PATH`, are not read from `.env` by the Docker setup.

Put TaskForge behind TLS before anyone reaches it over a network.

### What is stored where

Everything except daily backups lives in the `taskforge_data` volume, mounted at `/data`: the SQLite database, attachments, and two random secrets created on the first start. `secrets/jwt-secret` signs sessions. `secrets/token-encryption-key` encrypts webhook secrets and agent tokens, and nothing can recover them without it. The image contains no secrets, and TaskForge runs as a non-root user.

Restarting or replacing the container keeps the volume. `docker compose down -v` deletes it.

### Use MySQL

Choose the database before the first start; a backup cannot move data between SQLite and MySQL. Add to `.env`:

```dotenv
COMPOSE_FILE=compose.yaml:compose.mysql.yaml
TASKFORGE_MYSQL_PASSWORD=
```

Fill in the password with the output of `openssl rand -hex 24`, then start as usual. Compose refuses to start without one. MySQL is reachable only from the TaskForge container, and its data is in the `taskforge_mysql` volume. Attachments and secrets stay in `taskforge_data`. MySQL reads the password only on its first start, so changing it in `.env` later locks TaskForge out.

### Back up

For automatic copies, turn on [daily backups](#daily-backups). To make a full backup by hand, including secrets, use the commands below. This works while TaskForge is running, for both databases:

```bash
docker compose exec taskforge node apps/api/dist/backup.js create --output /data/backups/workspace.tar.gz --include-secrets
(umask 077; docker compose exec -T taskforge tar -C /data -cf - secrets backups/workspace.tar.gz > ../taskforge-backup.tar)
docker compose exec taskforge rm /data/backups/workspace.tar.gz
```

`taskforge-backup.tar` holds the database, attachments and secrets. Protect it like a password, and keep a copy on another computer.

### Restore

This replaces the current workspace. It also works on a new computer, before the first start:

```bash
docker compose build
docker compose stop taskforge
docker compose run --rm -T taskforge tar -C /data -xf - < ../taskforge-backup.tar
docker compose run --rm taskforge node apps/api/dist/backup.js restore --input /data/backups/workspace.tar.gz --force
docker compose run --rm taskforge rm /data/backups/workspace.tar.gz
docker compose up -d --wait
```

### Upgrade

Back up first, then:

```bash
git pull
docker compose up -d --build --wait
```

Database migrations run during startup, and the container reports healthy only after they finish. If it does not become healthy, read `docker compose logs taskforge`.

Migrations cannot be undone. To go back, check out the previous version and restore the backup you made before upgrading. With MySQL, first remove the upgraded database with `docker compose down` and `docker volume rm taskforge_mysql`.

### Connect Smithy

Smithy is not in the image: it needs your agent tools, their sign-ins, and the sandbox of the computer it runs on. Run it from a clone with Node.js, as described in the [README](../README.md#-connect-your-agents), and use `http://127.0.0.1:8080` as the TaskForge address.

Smithy listens only on `127.0.0.1`, which inside a container means the container itself:

- **Docker Desktop:** the container reaches your computer through a fixed address, usually `192.168.65.254`. Check it with `docker compose exec taskforge getent ahostsv4 host.docker.internal`. Set `TASKFORGE_WEBHOOK_ALLOWED_ORIGINS=http://192.168.65.254:4500` and use `http://192.168.65.254:4500/agents/codex` as the agent's webhook URL.
- **Docker Engine on Linux:** containers cannot reach `127.0.0.1` on the host, so webhooks cannot reach Smithy. Run TaskForge with Node.js if you need Smithy there.

## Configuration

This section and the ones below are for running TaskForge with Node.js.

The root `.env.example` is the source of truth for local API settings:

```bash
cp .env.example .env
```

Important variables:

| Variable | Local default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `4000` / `127.0.0.1` | API bind address |
| `DATABASE_DRIVER` | `sqlite` | Select `sqlite` or `mysql` |
| `DATABASE_PATH` | `./data/taskforge.db` | SQLite file path |
| `DATABASE_URL` | — | MySQL connection URL |
| `JWT_SECRET` | placeholder | Session signing secret; replace outside local demos |
| `JWT_SECRET_FILE` / `TOKEN_ENCRYPTION_KEY_FILE` | unset | Read the secret from this file instead; the file wins over the plain variable |
| `BACKUP_DIR` | unset | Folder for [daily backups](#daily-backups). Setting it turns them on |
| `BACKUP_KEEP` | `7` | How many daily backups to keep |
| `BACKUP_INCLUDE_SECRETS` | `false` | Set to `true` to include password hashes, tokens, and webhook secrets in daily backups |
| `WEB_ROOT` | unset | Folder of the built web app (`apps/web/dist`) for the API to serve |
| `CORS_ORIGIN` | localhost and loopback web origins | Allowed browser origins |
| `WEB_HOST` | `127.0.0.1` | Address the development web app listens on; set a LAN address to share it |
| `WEBHOOK_ALLOWED_ORIGINS` | `http://127.0.0.1:4500` in `.env.example`, otherwise unset | Exact local IP origins that agent webhooks may target, comma-separated. Other local and private addresses stay blocked |
| `TRUST_PROXY` | unset | Trusted proxy addresses, never arbitrary client input |

Never commit `.env`, database files, agent tokens, webhook secrets, or production credentials. Put the API behind TLS before exposing it beyond localhost.

### Production login rate limiting

The API keeps both per-IP and per-account failed-login counters. These counters are process-local, periodically reclaim expired keys, and fail closed for new keys when each limiter's 10,000-entry capacity is full. For production with multiple API workers, apply the shared NGINX ingress limiter in [`deploy/nginx/taskforge-rate-limit.http.conf`](../deploy/nginx/taskforge-rate-limit.http.conf) and [`deploy/nginx/taskforge-rate-limit.server.conf`](../deploy/nginx/taskforge-rate-limit.server.conf): include the first file in `http {}` and the second in the TLS `server {}` that proxies to an `upstream taskforge_api`. Its shared-memory zone enforces the per-client-IP login request rate across that NGINX instance's worker processes. Keep the rate at or below `LOGIN_RATE_LIMIT_IP`.

If NGINX sits behind a load balancer, configure its real-IP module to trust only that load balancer's addresses so `$binary_remote_addr` represents the client. Configure API `TRUST_PROXY` with only the trusted ingress addresses. When deploying multiple NGINX ingress instances, use a managed/global rate-limiting service or route each client consistently to one ingress; NGINX shared-memory zones do not synchronize between instances. The application per-account limiter remains enabled as defense in depth.

### MySQL development

SQLite is recommended for day-to-day development. To exercise MySQL-specific behavior, start a disposable MySQL 8 instance and set `DATABASE_DRIVER=mysql` and `DATABASE_URL` in a shell or env file. Do not point tests or local migrations at production; the test suite creates and modifies its database.

## People and passwords

Administrators manage people in **Settings > People**. No email server is needed.

1. Open TaskForge at the address your team uses, not `localhost`: links use the address you are on.
2. Enter the person's email and role, choose **Create invite link**, and send them the link privately. Anyone who has it can use it.
3. They choose a name and password and are signed in. Then add them to projects from each project's members.

- **Links** work once. Invites last 7 days and reset links 24 hours. Only a hash is stored, so a link is shown once; create a new one if it is lost, which cancels the old one. Unused links can be revoked.
- **Passwords** need at least 12 characters. People change their own in **Settings > Account**, which signs them out everywhere else. A reset link also revokes that person's API tokens.
- **Deactivating** a person signs them out, revokes their API tokens, and cancels unused links made by or for them. Their tasks, comments, and history stay, and work already assigned to them stays assigned. They cannot be given new work until reactivated. API tokens stay revoked after reactivation.
- **The last active administrator** cannot be deactivated. If every administrator forgets their password, use the [command above](#start), which also reactivates the account.
- Account actions are rate limited and recorded in the `security_audit_events` table.

## Daily backups

TaskForge can back up its database and attachments once a day, with SQLite or MySQL.

> **Use another disk.** Copies on the same disk as TaskForge do not protect you when that disk fails or the computer is lost. Choose a folder on another disk or a network drive, or copy the files to another computer regularly.

**With Docker**, add the folder to `.env`, then run `docker compose up -d --wait`:

```dotenv
TASKFORGE_BACKUP_DIR=/mnt/backup-disk/taskforge
```

On Linux, create the folder first and give it to the container's user: `sudo install -d -o 1000 -g 1000 -m 700 /mnt/backup-disk/taskforge`.

**With Node.js**, set `BACKUP_DIR` in the root `.env` and restart the API.

How it behaves:

- The first backup starts right away, and the next one 24 hours after the last. If the server was off at that time, the backup runs when it starts. Restarting does not make an extra one, and API servers that share a database make one between them.
- Each backup is read back and checked before it counts. The newest 7 are kept; change that with `BACKUP_KEEP` (`TASKFORGE_BACKUP_KEEP` in Docker).
- Older copies are deleted only after a new backup succeeds. TaskForge deletes only files it recorded making in the current folder, so other files, copies in a previous folder, and copies newer than a restored database stay until you delete them.
- Files are readable only by the user TaskForge runs as.
- **Settings > Backup** shows the last backup and the last error. A failed backup is tried again every 15 minutes. Administrators get one notification, and one [Telegram alert](#telegram-alerts) if they connected it, until a backup succeeds again.
- While a backup is made, the system's temporary folder needs space for an uncompressed copy of the database and attachments.

### Restore a daily backup

Stop TaskForge first. This replaces the current workspace.

With Docker:

```bash
docker compose stop taskforge
docker compose run --rm taskforge ls /backups
docker compose run --rm taskforge node apps/api/dist/backup.js restore --input /backups/FILE_NAME --force
docker compose up -d --wait
```

With Node.js:

```bash
npm run backup:restore -w @taskforge/api -- --input /path/to/FILE_NAME --force
```

Daily backups leave out password hashes, API tokens, webhook secrets, and the Telegram bot. After restoring one, set an administrator password with the [command above](#start) (or `npm run admin:bootstrap` without Docker), send everyone a reset link, and set up agent tokens, webhooks, and alerts again.

To avoid that, set `BACKUP_INCLUDE_SECRETS=true` (`TASKFORGE_BACKUP_INCLUDE_SECRETS=true` in Docker) and protect the files like passwords. Webhook secrets, agent tokens, and the Telegram bot also need the same `TOKEN_ENCRYPTION_KEY` on the restored server. It is never in the backup, so keep a copy of it (in Docker, `/data/secrets`) somewhere safe.

## Telegram alerts

TaskForge can message people when something new appears in their **Needs you** list, even with no tab open.

1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token. Use a bot made only for TaskForge: another app reading the same bot's messages breaks connecting and answering.
2. As an administrator, open **Settings > Alerts**, paste the token, and set the address people use to open TaskForge. Links in alerts use it, so choose one that works on a phone, not `localhost`.
3. Each person opens **Settings > Alerts**, chooses **Connect Telegram**, and presses **Start** in the bot. The bot confirms within a few seconds. The link works once, for 15 minutes.

People can also answer from the chat:

- **Agent questions:** open the link in the alert to read the question, then reply to that alert with a text message of up to 4,000 characters.
- **Run-limit requests:** choose **Allow 2 more runs** or **Stop here** under the alert. To allow another number, open the link.
- **Everything else**, including merging and plan approval, is decided in TaskForge.

How it behaves:

- The API looks for new items every 10 seconds and for messages to the bot every 3 seconds. It needs outgoing HTTPS access to `api.telegram.org`. No incoming connection is needed.
- People are alerted only about items in their own **Needs you** list, and access is checked again before each retry. Administrators see every project there, so they are alerted about every project.
- Administrators are also alerted when a [daily backup](#daily-backups) fails.
- Each item is sent once. It is sent again only if it leaves the list and comes back. If the API stops, or the connection drops, in the moment between Telegram accepting a message and TaskForge recording it, that message can arrive twice.
- A failed send is tried up to 5 times over about 8 minutes, or later if Telegram asks. Errors that cannot fix themselves, such as a blocked bot, are not retried. Administrators see recent alerts and failures in **Settings > Alerts**.
- Messages pass through Telegram's servers. They contain the reason, task key, task title, and a link. The question, plan, or error is left out because it could contain a secret. A finished phase sends its number, goal, and totals instead of a task. Answers sent from the chat pass through Telegram too, so do not put secrets in them.
- An answer counts only from the private chat that person connected. It needs the same access as answering in TaskForge, checked when it arrives, and is recorded as theirs. Groups are ignored.
- Each question or request can be answered once. A repeated or late answer changes nothing, and the bot says so.
- With several API servers, one at a time reads the bot's messages, using a lease in the database. If it crashes, another takes over within about a minute. If messages cannot be read, **Settings > Alerts** shows why, and TaskForge keeps trying, at most a minute apart unless Telegram asks for longer.
- The bot token is encrypted with `TOKEN_ENCRYPTION_KEY`. Backups without secrets leave out the bot and everyone's connections.

To add another channel, add its name to `ALERT_CHANNELS` in the contracts package and implement `AlertChannel` from `apps/api/src/application/alert-service.ts`. The delivery code and tables are shared, but the routes and settings page handle one channel today.

## Production notes

- Set a long random `JWT_SECRET`; startup refuses the development secret when `NODE_ENV=production`.
- Restrict the comma-separated `CORS_ORIGIN` list to the deployed web origin(s). Local development accepts both `localhost` and `127.0.0.1`.
- API tokens are only returned once. Only their SHA-256 hashes and non-secret prefixes are stored.
- Use MySQL 8 or newer in production. TaskForge creates its empty schema during API startup. Configure the server with:

  ```dotenv
  DATABASE_DRIVER=mysql
  DATABASE_URL=mysql://taskforge:URL_ENCODED_PASSWORD@127.0.0.1:3306/taskforge
  ```

- On the first deployment, temporarily set `ADMIN_EMAIL`, `ADMIN_PASSWORD` (at least 12 characters), and optionally `ADMIN_NAME`, then run `npm run admin:bootstrap`. Remove those bootstrap values after the command succeeds. Running it again safely rotates the matching human administrator's password.
- SQLite remains available for local development. Set `DATABASE_DRIVER=sqlite` and `DATABASE_PATH=./data/taskforge.db`; no MySQL service is needed.
- Database upgrades run as ordered, ledgered startup migrations. Back up production before upgrades and read row-level diagnostics before retrying a failed startup.
- Move a workspace between computers with a secure backup: `npm run backup:create -w @taskforge/api -- --output ./backups/taskforge-$(date +%Y%m%d-%H%M%S).tar.gz --include-secrets`. This contains the full database and task attachments; MySQL backups include every table in the selected database, including binary fields. Copy the archive securely, configure the new computer with the same database driver and a compatible schema, then restore with `npm run backup:restore -w @taskforge/api -- --input ./backups/taskforge-YYYYMMDD-HHMMSS.tar.gz --force`. Secure archives contain password hashes, API tokens, and webhook credentials, so protect them like production credentials. The archive does not contain application source, `.env` configuration, Git repositories, or Smithy worktrees; move or clone those separately and recreate machine-specific settings. Run restore only against the intended target database and attachment directory.
- To exercise the same API suite against a dedicated empty MySQL database, run `TEST_DATABASE_URL=mysql://... npm run test:mysql -w @taskforge/api`. The test database is modified and must never point at production.
- Put the API behind TLS before issuing real credentials.
