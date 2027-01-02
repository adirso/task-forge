import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubClient } from "../src/github.js";
const url = "https://github.com/example/repo/pull/1", head = "a".repeat(40);
const pr = { head: { sha: head }, base: { ref: "main" }, merged: false, draft: false, state: "open" };
function fixture(options: { checkStatus?: string; conclusion?: string; app?: number; status?: string; protectionCode?: number; rules?: any[]; protection?: any } = {}) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = String(input); calls.push({ url: path, init });
    let body: unknown = {};
    let status = 200;
    if (path.includes("/protection/")) { status = options.protectionCode ?? 200; body = options.protection ?? { checks: [{ context: "CI", app_id: 42 }], contexts: ["CI"] }; }
    else if (path.includes("/rules/")) body = options.rules ?? [];
    else if (path.includes("/check-runs")) body = { check_runs: [{ name: "CI", head_sha: head, app: { id: options.app ?? 42 }, status: options.checkStatus ?? "completed", conclusion: options.conclusion ?? "success", html_url: "https://github.com/example/repo/actions/runs/1" }] };
    else if (path.includes("/statuses")) body = options.status ? [{ context: "CI", state: options.status }] : [];
    else if (init?.method === "PUT") body = { merged: true };
    return new Response(JSON.stringify(body), { status });
  };
  return { client: new GithubClient("test-only", fetcher), calls };
}

test("GitHub merge uses expected SHA and requires affirmative confirmation", async () => {
  const { client, calls } = fixture();
  await client.merge(url, head);
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { sha: head, merge_method: "squash" });
  const denied = new GithubClient("test-only", async () => new Response('{"merged":false}'));
  await assert.rejects(denied.merge(url, head), /did not confirm/);
});
for (const [options, expected] of [
  [{}, "PASS"], [{ conclusion: "failure" }, "FAIL"], [{ checkStatus: "in_progress" }, "PENDING"], [{ app: 7 }, "PENDING"],
] as const) test(`check evidence maps ${JSON.stringify(options)} to ${expected}`, async () => {
  const { client } = fixture(options);
  const result = await client.evidence(url, pr);
  assert.equal(result.headSha, head); assert.equal(result.checks[0]?.status, expected);
});

test("a failing legacy status with the same context cannot be hidden by a passing run", async () => {
  const { client } = fixture({ protection: { contexts: ["CI"] }, status: "failure" });
  assert.equal((await client.evidence(url, pr)).checks[0]?.status, "FAIL");
});

test("rulesets are honored when classic branch protection is absent", async () => {
  const { client } = fixture({ protectionCode: 404, rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI", integration_id: 42 }] } }] });
  assert.deepEqual((await client.evidence(url, pr)).requiredChecks, ["CI"]);
});

test("permissions and missing required-check configuration fail closed", async () => {
  await assert.rejects(fixture({ protectionCode: 403 }).client.evidence(url, pr), /403/);
  await assert.rejects(fixture({ protectionCode: 404 }).client.evidence(url, pr), /At least one/);
});

test("check pagination is exhausted before evaluating required contexts", async () => {
  const fetcher: typeof fetch = async (input) => {
    const path = String(input);
    if (path.includes("/protection/")) return Response.json({ contexts: ["last"] });
    if (path.includes("/rules/") || path.includes("/statuses")) return Response.json([]);
    return Response.json({ check_runs: path.includes("page=2") ? [{ name: "last", head_sha: head, status: "completed", conclusion: "success", app: { id: 1 } }] : Array.from({ length: 100 }, (_, i) => ({ name: `other-${i}`, head_sha: head, status: "completed", conclusion: "success", app: { id: 1 } })) });
  };
  assert.equal((await new GithubClient("test-only", fetcher).evidence(url, pr)).checks[0]?.status, "PASS");
});

for (const [state, expected] of [
  [{ mergeable: false, mergeable_state: "dirty" }, true], [{ mergeable: true, mergeable_state: "blocked" }, false], [{ mergeable: null, mergeable_state: "unknown" }, undefined], [{}, undefined],
] as const) test(`merge conflicts are reported only once GitHub knows: ${JSON.stringify(state)}`, async () => {
  const { client } = fixture();
  assert.equal((await client.evidence(url, { ...pr, ...state })).mergeConflict, expected);
});

test("verified diff covers both rename paths and rejects incomplete or stale snapshots", async () => {
  const current = { ...pr, base: { ...pr.base, sha: "b".repeat(40) }, additions: 2, deletions: 1, changed_files: 1 };
  const file = { filename: "new.ts", previous_filename: "auth/old.ts", status: "renamed", additions: 2, deletions: 1 };
  const client = new GithubClient("", async input => Response.json(String(input).includes("/files?") ? [file] : current));
  assert.deepEqual(await client.diff(url, current), { paths: ["new.ts", "auth/old.ts"], files: 1, lines: 3 });
  await assert.rejects(client.diff(url, { ...current, changed_files: 2 }), /Incomplete/);
  await assert.rejects(client.diff(url, { ...current, head: { sha: "c".repeat(40) } }), /stale/);
});
