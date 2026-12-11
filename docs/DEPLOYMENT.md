# Configuration and deployment

Back to the [README](../README.md).

## Configuration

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
