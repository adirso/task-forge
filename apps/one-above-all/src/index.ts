import { existsSync } from "node:fs";
import { TaskForgeApi } from "./api.js";
import { loadConfig } from "./config.js";
import { Manager } from "./worker.js";

const log = (message: string) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);

try {
  // Variables that are already set win over the file.
  if (existsSync(".env")) process.loadEnvFile(".env");
  const config = loadConfig();
  const manager = new Manager(new TaskForgeApi(config.apiUrl, config.token), log);
  const abort = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => abort.abort());
  if (process.argv.includes("--once")) {
    if (!(await manager.runCycle(abort.signal))) process.exitCode = 1;
  } else {
    log(`One Above All is running against ${config.apiUrl}`);
    await manager.run(config.pollIntervalMs, abort.signal);
    log("One Above All stopped");
  }
} catch (error) {
  process.stderr.write(`One Above All could not start: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
}
