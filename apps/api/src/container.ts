/** Entry point of the Docker image: prepares a new data volume, then starts the API and web app. */
import path from "node:path";
import { ensureSecretFile } from "./lib/secret-file.js";

for (const variable of ["JWT_SECRET_FILE", "TOKEN_ENCRYPTION_KEY_FILE"]) {
  const filePath = process.env[variable];
  if (filePath) ensureSecretFile(filePath);
}

// Imported after the secrets exist, because loading the configuration reads them.
const { config } = await import("./config.js");
const { db } = await import("./db/database.js");
const { ensureFirstAdministrator } = await import("./db/administrators.js");
const { buildApp } = await import("./app.js");

const email = process.env.ADMIN_EMAIL?.trim().toLowerCase() || "admin@taskforge.local";
const passwordFile = path.join(path.dirname(config.attachmentsPath), "initial-admin-password");
// The first query waits for the migrations, so the health check passes only on a ready database.
const created = await ensureFirstAdministrator({ email, passwordFile });

const app = await buildApp();
if (created) app.log.info(`Created the first administrator, ${email}. The password is in ${passwordFile}`);
await app.listen({ port: config.port, host: config.host });

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // Closing SQLite merges its write-ahead log, so the stopped volume holds one complete database file.
  await app.close();
  await db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
