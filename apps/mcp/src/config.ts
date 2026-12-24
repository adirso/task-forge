export type Config = { url: string; token: string };

/** Error messages never include the configured values: the URL may embed credentials. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const rawUrl = (env.TASKFORGE_URL ?? env.TASKFORGE_API_URL)?.trim();
  const token = env.TASKFORGE_TOKEN?.trim();
  if (!rawUrl) throw new Error("TASKFORGE_URL is required, for example http://127.0.0.1:4000");
  if (!token) throw new Error("TASKFORGE_TOKEN is required. Create an agent token in Settings > Agents.");
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("TASKFORGE_TOKEN contains spaces or characters that are not valid in a token");
  const url = URL.canParse(rawUrl) ? new URL(rawUrl) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("TASKFORGE_URL must be an http or https address without credentials, a query, or a fragment");
  return { url: url.href.replace(/\/+$/, ""), token };
}
