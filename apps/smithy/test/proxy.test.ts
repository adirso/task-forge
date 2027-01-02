import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { startProxy } from "../src/proxy.js";
import { parseSandboxPolicy, buildSandboxInvocation } from "../src/sandbox.js";
import { executeCommand } from "../src/command.js";

const policy = parseSandboxPolicy('{"networkAllow":["@github","@npm","@anthropic","@openai","@taskforge"]}');

test("filtered policies require exact DNS names and ports", () => {
  for (const rule of ["*.example.com:443", "example.com:*", "127.0.0.1:80", "[::1]:443", "2130706433:80", "0x7f000001:80", "@unknown"]) {
    assert.throws(() => parseSandboxPolicy(JSON.stringify({ networkAllow: [rule] })));
  }
});

for (const platform of ["linux", "darwin"] as const) {
  test(platform + " grants only the proxy route and requires a live endpoint", async () => {
    const options = { platform, resolveExecutable: async (name: string) => "/usr/bin/" + name, pathExists: async () => true };
    await assert.rejects(buildSandboxInvocation("provider", [], "/work", policy, options), /running proxy/);
    const { args } = await buildSandboxInvocation("provider", [], "/work", policy, {
      ...options, proxy: { port: 3128, socket: "/private/proxy" },
    });
    assert.doesNotMatch(args.join(" "), /github.com|share-net|dnssd/);
    if (platform === "linux") {
      assert.ok(args.includes("--unshare-all"));
      assert.ok(args.includes("/private/proxy"));
      assert.ok(args.includes("/usr/bin/socat"));
    } else {
      assert.deepEqual(args.join(" ").match(/\(allow network-outbound[^)]*\)/g), ['(allow network-outbound (remote tcp "localhost:3128")']);
    }
  });
}

test("proxy enforces destinations, substitutes run credentials and closes", async t => {
  const key = randomUUID();
  const origin = http.createServer((req, res) => {
    res.end(req.headers.authorization === "Bearer " + key ? "authenticated" : "public");
  });
  origin.listen(0, "127.0.0.1");
  try { await once(origin, "listening"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("Host forbids loopback listeners");
    throw error;
  }
  t.after(() => origin.close());
  const address = origin.address();
  assert.ok(address && typeof address !== "string");
  const host = "localhost:" + address.port;
  const env: NodeJS.ProcessEnv = { TASKFORGE_TOKEN: key, TASKFORGE_API_URL: "http://127.0.0.1:" + address.port };
  const denied: string[] = [];
  const proxy = await startProxy([host, "@taskforge"], env, name => denied.push(name), "darwin");
  t.after(() => proxy.close());
  assert.notEqual(env.TASKFORGE_TOKEN, key);
  function request(path: string, method = "GET") {
    return new Promise<string>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: proxy.port, method, path, agent: false,
        headers: { authorization: "Bearer " + env.TASKFORGE_TOKEN } }, res => {
        let body = "";
        res.on("data", chunk => body += chunk);
        res.on("end", () => resolve(res.statusCode + body));
      });
      req.on("connect", (res, socket) => { socket.destroy(); resolve(String(res.statusCode)); });
      req.on("error", reject).end();
    });
  }
  assert.equal(await request("http://" + host + "/"), "200public");
  assert.equal(await request("/api/context"), "200authenticated");
  assert.equal(await request(host, "CONNECT"), "200");
  assert.equal(await request("http://other.example/path?private=value"), "403");
  assert.equal(await request("other.example:443", "CONNECT"), "403");
  assert.equal(await request("127.0.0.1:" + address.port, "CONNECT"), "403");
  assert.deepEqual(denied, ["other.example", "other.example", "invalid"]);
  await proxy.close();
  await assert.rejects(request("/api/context"));
});

test("native sandbox denies direct connections while allowing proxied HTTP", { skip: !process.env.SMITHY_TEST_NETWORK }, async t => {
  const server = http.createServer((_, res) => res.end("reachable")).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  const command = 'curl -fsS -x "$HTTP_PROXY" http://localhost:' + port +
    '/ && ! curl --noproxy "*" -fsS http://127.0.0.1:' + port + '/ && ! curl -fsS -x "$HTTP_PROXY" http://blocked.example/';
  const result = await executeCommand('/bin/sh -c "{prompt}"', command, process.cwd(), 15000, undefined, undefined, undefined,
    { ...policy, networkAllow: ["localhost:" + port] });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "reachable");
});

test("proxy handlers pin upstream credentials and log only blocked hostnames", async t => {
  const server = http.createServer();
  t.mock.method(http, "createServer", (listener: () => void) => server.on("request", listener));
  t.mock.method(server, "listen", () => queueMicrotask(() => server.emit("listening")));
  const sent: (http.RequestOptions & { headers: http.OutgoingHttpHeaders })[] = [];
  t.mock.method(http, "request", (options: http.RequestOptions) => {
    sent.push(options);
    return { on() {}, destroy() {} };
  });
  const key = randomUUID();
  const env = { TASKFORGE_API_URL: "http://localhost:4000", TASKFORGE_TOKEN: key };
  const logs: string[] = [];
  const proxy = await startProxy(["@taskforge", "allowed.example:80"], env, host => logs.push(host), "darwin");
  assert.notEqual(env.TASKFORGE_TOKEN, key);
  const headers = { host: "untrusted.example", authorization: "Bearer " + env.TASKFORGE_TOKEN };
  const response = { on() {}, writeHead(status: number) { assert.equal(status, 403); return this; }, end() {} };
  for (const url of ["/api/context", "http://allowed.example/", "http://blocked.example/private?query=value"]) {
    server.emit("request", { url, headers, pipe() {} }, response);
  }
  server.emit("connect", { url: "other.example:443", headers }, { end(line: string) { assert.match(line, /403/); } });
  assert.deepEqual(logs, ["blocked.example", "other.example"]);
  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.host, "localhost");
  assert.equal(sent[0]?.port, 4000);
  assert.ok(sent[0]?.headers?.authorization === "Bearer " + key);
  assert.equal(sent[1]?.host, "allowed.example");
  assert.ok(sent[1]?.headers?.authorization !== "Bearer " + key);
  await proxy.close();
});
