export interface ManagerConfig { apiUrl: string; token: string; pollIntervalMs: number }

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ManagerConfig {
  const token = env.ONE_ABOVE_ALL_TOKEN?.trim();
  if (!token) throw new Error("ONE_ABOVE_ALL_TOKEN is required: create a token with the task:orchestrate permission for the manager agent");
  const apiUrl = (env.TASKFORGE_API_URL?.trim() || "http://127.0.0.1:4000").replace(/\/+$/, "");
  const url = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("TASKFORGE_API_URL must be an http or https address without credentials, a query, or a fragment");
  const pollIntervalMs = Number(env.ONE_ABOVE_ALL_POLL_INTERVAL_MS?.trim() || 10_000);
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1_000 || pollIntervalMs > 30_000) throw new Error("ONE_ABOVE_ALL_POLL_INTERVAL_MS must be a whole number from 1000 to 30000");
  return { apiUrl, token, pollIntervalMs };
}
