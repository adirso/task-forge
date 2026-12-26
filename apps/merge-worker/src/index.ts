import { existsSync } from "node:fs";
import { loadConfig } from "./config.js";
import { GithubApi } from "./github.js";
import { TaskForgeApi } from "./taskforge.js";
import { MergeWorker } from "./worker.js";

const log = (message: string) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);

try {
  // Variables that are already set win over the file.
  if (existsSync(".env")) process.loadEnvFile(".env");
  const config = loadConfig();
  const worker = new MergeWorker(new TaskForgeApi(config.apiUrl, config.token), new GithubApi(config.github), config, log);
  const abort = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => abort.abort());
  if (process.argv.includes("--once")) {
    if (!(await worker.runCycle(abort.signal))) process.exitCode = 1;
  } else {
    log(`The Merge Worker is running against ${config.apiUrl}`);
    await worker.run(config.pollIntervalMs, abort.signal);
    log("The Merge Worker stopped");
  }
} catch (error) {
  process.stderr.write(`The Merge Worker could not start: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
}
