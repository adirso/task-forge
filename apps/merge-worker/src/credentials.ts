import { createSign } from "node:crypto";

/** Installation tokens expire hourly; refresh five minutes early, without logging credentials. */
export function installationToken(credentials: { appId: string; installationId: string; privateKey: string }, fetcher: typeof fetch = fetch, now = Date.now): () => Promise<string> {
  let cached: { token: string; expiresAt: number } | null = null;
  return async () => {
    if (cached && cached.expiresAt > now() + 300_000) return cached.token;
    const seconds = Math.floor(now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ iat: seconds - 30, exp: seconds + 540, iss: credentials.appId })).toString("base64url");
    const signer = createSign("RSA-SHA256"); signer.update(`${header}.${payload}`);
    const jwt = `${header}.${payload}.${signer.sign(credentials.privateKey, "base64url")}`;
    const response = await fetcher(`https://api.github.com/app/installations/${encodeURIComponent(credentials.installationId)}/access_tokens`, { method: "POST", signal: AbortSignal.timeout(30_000), redirect: "error", headers: { accept: "application/vnd.github+json", authorization: `Bearer ${jwt}` } });
    if (!response.ok) throw new Error(`GitHub installation token request failed (${response.status})`);
    const body = await response.json() as { token?: string; expires_at?: string };
    const expiresAt = Date.parse(body.expires_at ?? "");
    if (!body.token || !Number.isFinite(expiresAt) || expiresAt <= now() + 300_000) throw new Error("GitHub returned an invalid installation token");
    cached = { token: body.token, expiresAt };
    return cached.token;
  };
}
