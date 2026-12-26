import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { GithubApi, GithubError } from "../src/github.js";
import { ApiError, TaskForgeApi } from "../src/taskforge.js";

const ref = { owner: "acme", repository: "app", number: 7 };
const head = "a".repeat(40);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
/** Answers by "METHOD path", and records every request. */
function fakeFetch(answer: (request: string, init: RequestInit) => Response) {
  const requests: Array<{ request: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const request = `${init.method} ${String(input).replace("https://api.github.com", "")}`;
    requests.push({ request, init });
    return answer(request, init);
  }) as typeof fetch;
  return { fetchImpl, requests };
}
const bearer = (init: RequestInit) => (init.headers as Record<string, string>).authorization!.replace("Bearer ", "");

test("required checks come from branch protection and rulesets", async () => {
  const { fetchImpl, requests } = fakeFetch((request) => request.includes("/rules/")
    ? json([{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "E2E" }, { context: "Quality" }] } }])
    : json({ protection: { required_status_checks: { contexts: ["Quality"], checks: [{ context: "Quality" }, { context: "Lint" }] } } }));
  assert.deepEqual(await new GithubApi({ token: "t" }, fetchImpl).requiredChecks(ref, "release/1.0"), ["Quality", "Lint", "E2E"]);
  assert.deepEqual(requests.map(({ request }) => request), ["GET /repos/acme/app/branches/release%2F1.0", "GET /repos/acme/app/rules/branches/release%2F1.0?per_page=100&page=1"]);
});

test("missing rulesets are ignored, but not a rate limit", async () => {
  const api = (status: number, headers = {}) => new GithubApi({ token: "t" }, fakeFetch((request) => request.includes("/rules/") ? json({ message: "Upgrade to GitHub Pro" }, status, headers) : json({})).fetchImpl);
  assert.deepEqual(await api(403).requiredChecks(ref, "main"), []);
  assert.deepEqual(await api(404).requiredChecks(ref, "main"), []);
  await assert.rejects(api(403, { "x-ratelimit-remaining": "0" }).requiredChecks(ref, "main"), { reason: "RATE_LIMIT" });
  await assert.rejects(api(500).requiredChecks(ref, "main"), { reason: "NETWORK" });
});

test("check runs and commit statuses are read completely", async () => {
  const run = (name: string, status: string, conclusion: string | null = null) => ({ name, status, conclusion, html_url: "https://github.com/acme/app/runs/1" });
  const first = Array.from({ length: 100 }, (_, index) => run(`job ${index}`, "completed", "success"));
  const { fetchImpl } = fakeFetch((request) => {
    if (request.includes("/status?")) return json({ statuses: [{ context: "ci/a", state: "success", target_url: "" }, { context: "ci/b", state: "error" }, { context: "ci/c", state: "pending" }] });
    return json({ check_runs: request.endsWith("page=1") ? first : [run("skipped", "completed", "skipped"), run("cancelled", "completed", "cancelled"), run("unknown", "completed"), run("queued", "queued")] });
  });
  const results = await new GithubApi({ token: "t" }, fetchImpl).checkResults(ref, head);
  assert.equal(results.length, 107);
  assert.deepEqual(results.slice(100).map(({ name, status }) => [name, status]), [["skipped", "PASS"], ["cancelled", "FAIL"], ["unknown", "FAIL"], ["queued", "PENDING"], ["ci/a", "PASS"], ["ci/b", "FAIL"], ["ci/c", "PENDING"]]);
  assert.equal(results[104]!.detailsUrl, null);
});

test("a merge names the authorized commit", async () => {
  const { fetchImpl, requests } = fakeFetch(() => json({ merged: true }));
  await new GithubApi({ token: "t" }, fetchImpl).merge(ref, head, "squash");
  assert.equal(requests[0]!.request, "PUT /repos/acme/app/pulls/7/merge");
  assert.deepEqual(JSON.parse(String(requests[0]!.init.body)), { sha: head, merge_method: "squash" });
});

test("GitHub's errors are told apart and hold no secrets", async () => {
  const cases: Array<[number, Record<string, string>, string]> = [[401, {}, "AUTHENTICATION"], [403, {}, "PERMISSION"], [403, { "retry-after": "60" }, "RATE_LIMIT"], [429, {}, "RATE_LIMIT"], [404, {}, "NOT_FOUND"], [301, {}, "NOT_FOUND"], [405, {}, "NOT_MERGEABLE"], [409, {}, "STALE_HEAD"], [422, {}, "NOT_MERGEABLE"], [502, {}, "NETWORK"]];
  for (const [status, headers, reason] of cases) {
    const api = new GithubApi({ token: "t" }, fakeFetch(() => json({ message: "Refused ghs_secret123" }, status, headers)).fetchImpl);
    await assert.rejects(api.merge(ref, head, "merge"), (error) => error instanceof GithubError && error.reason === reason && !error.message.includes("ghs_secret123"));
  }
  for (const [name, reason] of [["TimeoutError", "TIMEOUT"], ["TypeError", "NETWORK"]]) {
    const api = new GithubApi({ token: "t" }, (async () => { throw Object.assign(new Error("failed"), { name }); }) as typeof fetch);
    await assert.rejects(api.pullRequest(ref), (error) => error instanceof GithubError && error.reason === reason && error.outcomeUnknown);
  }
});

test("installation tokens are signed for, reused and renewed before they expire", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  let now = Date.parse("2026-01-01T12:00:00Z");
  let issued = 0;
  const { fetchImpl, requests } = fakeFetch((request) => request.startsWith("POST") ? json({ token: `installation-${issued += 1}`, expires_at: new Date(now + 3_600_000).toISOString() }, 201) : json({ state: "open", merged: false, merge_commit_sha: "f".repeat(40), head: { sha: head }, base: { ref: "main" } }));
  const api = new GithubApi({ appId: "12", installationId: "34", privateKey }, fetchImpl, () => now);
  assert.equal((await api.pullRequest(ref)).mergeCommitSha, null, "a test merge is not a merge");
  await api.pullRequest(ref);
  now += 56 * 60_000;
  await api.pullRequest(ref);
  assert.deepEqual(requests.map(({ request }) => request.split(" ")[0]), ["POST", "GET", "GET", "POST", "GET"]);
  assert.equal(requests[0]!.request, "POST /app/installations/34/access_tokens");
  assert.deepEqual([bearer(requests[2]!.init), bearer(requests[4]!.init)], ["installation-1", "installation-2"]);
  const [header, payload, signature] = bearer(requests[0]!.init).split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature!, "base64url"));
  assert.equal(JSON.parse(Buffer.from(payload!, "base64url").toString()).iss, "12");
  await assert.rejects(new GithubApi({ appId: "12", installationId: "34", privateKey: "nonsense" }, fetchImpl).pullRequest(ref), { reason: "AUTHENTICATION", message: "The GitHub App private key could not be read" });
});

test("TaskForge requests carry the token, and refusals are recognized", async () => {
  const { fetchImpl, requests } = fakeFetch((request) => request.startsWith("GET") ? json({ items: [] }) : json({ error: "Nobody authorized it token=abc" }, 409));
  const api = new TaskForgeApi("http://taskforge.test", "worker-token", fetchImpl);
  assert.deepEqual(await api.queue(), []);
  await assert.rejects(api.start("task-1", head), (error) => error instanceof ApiError && error.refused && error.message === "Nobody authorized it token=[REDACTED]");
  assert.deepEqual(requests.map(({ request }) => request), ["GET http://taskforge.test/api/merge-queue", "POST http://taskforge.test/api/tasks/task-1/gate/merge/start"]);
  assert.equal(bearer(requests[0]!.init), "worker-token");
});

test("the configuration needs its own credentials", () => {
  const token = { MERGE_WORKER_TOKEN: "worker" };
  assert.deepEqual(loadConfig({ ...token, MERGE_WORKER_GITHUB_TOKEN: "github", MERGE_WORKER_REQUIRED_CHECKS: " Quality, E2E ,,Quality" }), { apiUrl: "http://127.0.0.1:4000", token: "worker", method: "merge", pollIntervalMs: 60_000, github: { token: "github" }, requiredChecks: ["Quality", "E2E"] });
  const app = { MERGE_WORKER_GITHUB_APP_ID: "12", MERGE_WORKER_GITHUB_INSTALLATION_ID: "34", MERGE_WORKER_GITHUB_PRIVATE_KEY: "line 1\\nline 2" };
  assert.deepEqual(loadConfig({ ...token, ...app }).github, { appId: "12", installationId: "34", privateKey: "line 1\nline 2" });
  // Credentials meant for other TaskForge components are never picked up.
  assert.throws(() => loadConfig({ TASKFORGE_TOKEN: "other", GITHUB_TOKEN: "other" }), /MERGE_WORKER_TOKEN is required/);
  assert.throws(() => loadConfig({ ...token, GITHUB_TOKEN: "other" }), /Set either/);
  assert.throws(() => loadConfig({ ...token, ...app, MERGE_WORKER_GITHUB_TOKEN: "github" }), /Set either/);
  assert.throws(() => loadConfig({ ...token, MERGE_WORKER_GITHUB_APP_ID: "12" }), /set together/);
  const valid = { ...token, MERGE_WORKER_GITHUB_TOKEN: "github" };
  assert.throws(() => loadConfig({ ...valid, MERGE_WORKER_METHOD: "force" }), /merge, squash or rebase/);
  assert.throws(() => loadConfig({ ...valid, MERGE_WORKER_POLL_INTERVAL_MS: "5" }), /10000 to 600000/);
  assert.throws(() => loadConfig({ ...valid, TASKFORGE_API_URL: "http://user:pass@host" }), /without credentials/);
});
