import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { readSecretFile } from "./lib/secret-file.js";
import { parseWebhookAllowedOrigins } from "./lib/webhook.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
dotenv.config({ path: path.join(repoRoot, ".env") });

/** NAME_FILE points at a file holding the secret, as Docker secrets do, and wins over NAME. */
function secret(name: string) {
  const filePath = process.env[`${name}_FILE`];
  return filePath ? readSecretFile(filePath) : process.env[name];
}

const jwtSecret = secret("JWT_SECRET") ?? "development-only-change-me-taskforge-secret";

export const config = {
  port: Number(process.env.PORT ?? 4000),
  host: process.env.HOST ?? "127.0.0.1",
  databasePath: path.resolve(repoRoot, process.env.DATABASE_PATH ?? "data/taskforge.db"),
  attachmentsPath: path.resolve(repoRoot, process.env.ATTACHMENTS_PATH ?? "data/attachments"),
  databaseDriver: (process.env.DATABASE_DRIVER ?? (process.env.DATABASE_URL ? "mysql" : "sqlite")) as "sqlite" | "mysql",
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret,
  tokenEncryptionKey: secret("TOKEN_ENCRYPTION_KEY") ?? jwtSecret,
  /** Folder for daily backups. Unset turns the schedule off. */
  backupDirectory: process.env.BACKUP_DIR?.trim() ? path.resolve(repoRoot, process.env.BACKUP_DIR.trim()) : null,
  backupKeep: Number(process.env.BACKUP_KEEP?.trim() || 7),
  backupIncludeSecrets: process.env.BACKUP_INCLUDE_SECRETS === "true",
  /** Built web app to serve from the API. Unset when Vite or another web server does it. */
  webRoot: process.env.WEB_ROOT ? path.resolve(repoRoot, process.env.WEB_ROOT) : undefined,
  corsOrigins: (process.env.CORS_ORIGIN ?? "http://localhost:5173,http://127.0.0.1:5173")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  isProduction: process.env.NODE_ENV === "production",
  trustedProxy: process.env.TRUST_PROXY === "true" ? true : (process.env.TRUST_PROXY ? process.env.TRUST_PROXY.split(",").map((value) => value.trim()).filter(Boolean) : false),
  webhookAllowedOrigins: parseWebhookAllowedOrigins(process.env.WEBHOOK_ALLOWED_ORIGINS),
  loginRateLimitIp: Number(process.env.LOGIN_RATE_LIMIT_IP ?? 20),
  loginRateLimitAccount: Number(process.env.LOGIN_RATE_LIMIT_ACCOUNT ?? 8),
  sensitiveRateLimit: Number(process.env.SENSITIVE_RATE_LIMIT ?? 30),
  rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
  rateLimitMaxBackoffMs: Number(process.env.RATE_LIMIT_MAX_BACKOFF_MS ?? 15 * 60_000),
};

if (!(["sqlite", "mysql"] as const).includes(config.databaseDriver)) {
  throw new Error("DATABASE_DRIVER must be sqlite or mysql");
}

if (config.databaseDriver === "mysql" && !config.databaseUrl) {
  throw new Error("DATABASE_URL is required when DATABASE_DRIVER=mysql");
}

if (!Number.isInteger(config.backupKeep) || config.backupKeep < 1) {
  throw new Error("BACKUP_KEEP must be a whole number of at least 1");
}

if (config.isProduction && config.jwtSecret.startsWith("development-only")) {
  throw new Error("JWT_SECRET must be configured in production");
}

if (config.isProduction && config.tokenEncryptionKey.startsWith("development-only")) {
  throw new Error("TOKEN_ENCRYPTION_KEY or JWT_SECRET must be configured in production");
}
