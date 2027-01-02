import http from "node:http";
import https from "node:https";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { mkdtemp, rmdir } from "node:fs/promises";
import { once } from "node:events";

const presets = new Map([
  ["@github", ["github.com:443", "api.github.com:443"]],
  ["@npm", ["registry.npmjs.org:443"]],
  ["@anthropic", ["api.anthropic.com:443"]],
  ["@openai", ["api.openai.com:443"]],
  ["@taskforge", ["@taskforge"]],
]);

function destination(raw: string) {
  const match = /^([a-z0-9.-]{1,253}):([1-9]\d{0,4})$/i.exec(raw);
  const host = match?.[1]?.toLowerCase();
  const port = Number(match?.[2]);
  if (!host || port > 65535 || !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  try {
    // Reject IP literals and alternative numeric spellings.
    if (!net.isIP(host) && new URL("http://" + host).hostname === host) return { host, port };
  } catch { return; }
}

export function validRule(rule: string) {
  return presets.has(rule) || !!destination(rule);
}

export interface ProxyEndpoint { port: number; socket?: string }

export async function startProxy(rules: string[], env: NodeJS.ProcessEnv, blocked: (host: string) => void, platform = process.platform) {
  const allowed = new Set(rules.flatMap(rule => presets.get(rule) ?? [rule.toLowerCase()]));
  const permits = (host: string, port: number) => allowed.has(host + ":" + port);
  const sockets = new Set<net.Socket>();
  function track(socket: net.Socket) {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  }

  // Handles select a fixed origin. Never follow redirects with the real key.
  const services = new Map<string, { origin: URL; key: string; header: string }>();
  function service(url: string | undefined, name: string, base: string, header: string) {
    const key = env[name];
    delete env[name];
    if (!key || !url) return;
    const handle = randomUUID();
    services.set(handle, { origin: new URL(url), key, header });
    env[name] = handle;
    env[base] = "";
  }
  service(allowed.has("@taskforge") ? env.TASKFORGE_API_URL : undefined, "TASKFORGE_TOKEN", "TASKFORGE_API_URL", "authorization");
  service(permits("api.anthropic.com", 443) ? "https://api.anthropic.com" : undefined, "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "x-api-key");
  service(permits("api.openai.com", 443) ? "https://api.openai.com" : undefined, "OPENAI_API_KEY", "OPENAI_BASE_URL", "authorization");

  service(permits("api.openai.com", 443) ? "https://api.openai.com" : undefined, "CODEX_API_KEY", "OPENAI_BASE_URL", "authorization");
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    service(permits("api.anthropic.com", 443) ? "https://api.anthropic.com" : undefined, name, "ANTHROPIC_BASE_URL", "authorization");
  }

  const server = http.createServer((req, res) => {
    const raw = req.url ?? "";
    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    delete headers.connection;
    let host: string, port: number, path: string;
    let transport: typeof http.request = http.request;
    const bearer = headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const endpoint = services.get(bearer ?? String(headers["x-api-key"]));
    if (endpoint && req.method !== "TRACE" && raw.startsWith("/") && !raw.startsWith("//")) {
      const { origin, key, header } = endpoint;
      host = origin.hostname;
      port = Number(origin.port || (origin.protocol === "https:" ? 443 : 80));
      if (origin.protocol === "https:") transport = https.request;
      path = raw;
      delete headers.authorization;
      delete headers["x-api-key"];
      headers[header] = header === "authorization" ? "Bearer " + key : key;
      headers.host = origin.host;
    } else {
      const match = /^http:\/\/([^/?#]+)(\/.*)?$/i.exec(raw);
      const authority = match?.[1] ?? "";
      const target = destination(authority.includes(":") ? authority : authority + ":80");
      if (!target || !permits(target.host, target.port)) {
        blocked(target?.host ?? "invalid");
        res.writeHead(403).end();
        return;
      }
      ({ host, port } = target);
      headers.host = authority;
      path = match?.[2] ?? "/";
    }
    try {
      const upstream = transport({ host, port, path, method: req.method, headers, agent: false }, response => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.on("error", () => res.destroy()).pipe(res);
      });
      upstream.on("error", () => res.headersSent ? res.destroy() : res.writeHead(502).end());
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch { res.writeHead(400).end(); }
  });
  server.on("connection", track);
  server.on("connect", (req, client, head) => {
    const target = destination(req.url ?? "");
    if (!target || !permits(target.host, target.port)) {
      blocked(target?.host ?? "invalid");
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = net.connect(target.port, target.host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    track(upstream);
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });

  const dir = platform === "linux" ? await mkdtemp("/tmp/smithy-") : undefined;
  const socket = dir && dir + "/proxy";
  async function close() {
    for (const connection of sockets) connection.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    if (dir) await rmdir(dir).catch(() => {});
  }
  try {
    if (socket) server.listen(socket);
    else server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 3128;
    const url = "http://127.0.0.1:" + port;
    Object.assign(env, { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url,
      NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", NODE_USE_ENV_PROXY: "1" });
    for (const base of ["TASKFORGE_API_URL", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"]) {
      if (env[base] === "") env[base] = url + (base === "OPENAI_BASE_URL" ? "/v1" : "");
    }
    return { port, socket, close };
  } catch (error) {
    await close();
    throw error;
  }
}
