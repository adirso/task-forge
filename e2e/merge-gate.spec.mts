import { test, expect } from "@playwright/test";
import { GithubClient } from "../apps/merge-worker/src/github.js";
import { syncTask } from "../apps/merge-worker/src/worker.js";

for (const suite of ["workspace browser smoke", "mobile workspace smoke"]) test(`${suite}: owner authorizes and retries the reviewed commit in the merge panel`, async ({ page, request }, testInfo) => {
  const login = await request.post("/api/auth/login", { data: { email: "demo@taskforge.local", password: "demo1234" } });
  expect(login.ok()).toBeTruthy();
  const { token } = await login.json();
  const call = async (method: string, path: string, data?: unknown, credential = token) => {
    const result = await request.fetch(`/api${path}`, { method, headers: { authorization: `Bearer ${credential}` }, data });
    expect(result.ok(), `${method} ${path}: ${await result.text()}`).toBeTruthy();
    return result.status() === 204 ? null : result.json();
  };
  const suffix = Date.now().toString();
  const { project } = await call("POST", "/projects", { key: `G${suffix.slice(-6)}`, name: `Merge browser verification ${suffix}`, reviewPolicy: { requireIndependentReview: false, requiredReviewerCount: 1, allowedReviewerAgentIds: [] } });
  await call("PATCH", `/projects/${project.id}`, { reviewPolicy: { requireIndependentReview: false, requiredReviewerCount: 1, allowedReviewerAgentIds: [] } });
  const { user: reviewer } = await call("POST", "/users/agents", { name: `Gate reviewer ${suffix}` });
  const { user: worker } = await call("POST", "/users/agents", { name: `Gate worker ${suffix}` });
  for (const userId of [reviewer.id, worker.id]) await call("POST", `/projects/${project.id}/members`, { userId, role: "MEMBER" });
  const reviewToken = (await call("POST", `/users/${reviewer.id}/tokens`, { name: "Reviewer", permissions: ["task:gate:approve"] })).token;
  const workerToken = (await call("POST", `/users/${worker.id}/tokens`, { name: "Merge execution", permissions: ["task:read", "task:gate:evidence", "task:gate:execute"] })).token;
  const { task } = await call("POST", `/projects/${project.id}/tasks`, { title: "Reviewed commit awaits merge", status: "IN_REVIEW", pullRequestUrl: "https://github.com/example/repo/pull/1", pullRequestState: "OPEN" });
  const binding = { headSha: "a".repeat(40), pullRequestUrl: task.pullRequestUrl, baseRef: "main" };
  const target = "b".repeat(40);
  let failLookup = false;
  let failMerge = true;
  let mergeRequests = 0;
  let reads = 0;
  let onFinalRead: (() => Promise<unknown>) | null = null;
  const github = new GithubClient("test-only", async (input, init) => {
    const path = String(input);
    if (path.endsWith("/graphql")) return Response.json({ data: { repository: { mergeQueue: null, ref: { target: { oid: target } } }, node: { mergeQueueEntry: null } } });
    if (path.includes("/compare/")) return Response.json({ merge_base_commit: { sha: target } });
    if (path.includes("/protection/")) return Response.json({ strict: true, contexts: ["Quality"] });
    if (path.includes("/rules/") || path.includes("/statuses") || path.includes("/reviews?")) return Response.json([]);
    if (path.includes("/check-runs")) return Response.json({ check_runs: [{ name: "Quality", head_sha: binding.headSha, status: "completed", conclusion: "success", app: { id: 42 } }] });
    if (init?.method === "PUT") {
      expect(JSON.parse(String(init.body)).sha).toBe(binding.headSha);
      mergeRequests++;
      return failMerge ? Response.json({ message: "Upstream error" }, { status: 503 }) : Response.json({ merged: true });
    }
    if (failLookup) return Response.json({ message: "Bad credentials" }, { status: 401 });
    if (++reads === 2) await onFinalRead?.();
    return Response.json({ node_id: "PR_example", head: { sha: binding.headSha }, base: { ref: "main" }, state: "open", merged: false, draft: false });
  });
  const synchronize = () => syncTask(task, github, (path, method = "GET", body) => call(method, path.replace(/^\/api/, ""), body, workerToken));
  await synchronize(); // The real worker discovers CI and records evidence through HTTP.
  expect(mergeRequests).toBe(0);
  await page.goto("/");
  await page.evaluate((value) => localStorage.setItem("taskforge_token", value), token);
  await page.goto(`/?view=board&project=${project.key}&task=${project.key}-${task.number}`);
  const panel = page.getByRole("region", { name: "Merge gate" });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("button", { name: "Authorize merge" })).toBeDisabled();
  await call("POST", `/tasks/${task.id}/gate/approve`, { headSha: binding.headSha }, reviewToken);
  await expect(panel.getByRole("button", { name: "Authorize merge" })).toBeEnabled({ timeout: 10_000 });
  await panel.getByRole("button", { name: "Authorize merge" }).click();
  await expect(panel.getByRole("status")).toContainText("Merge authorized");
  expect((await call("GET", `/tasks/${task.id}`)).task.pullRequestState).toBe("OPEN");
  // Losing GitHub access before the pull request can be read is visible and retryable.
  failLookup = true;
  await expect(synchronize()).rejects.toThrow("Merge synchronization failed");
  expect(mergeRequests).toBe(0);
  await expect(panel.getByRole("status")).toContainText("Merge failed", { timeout: 10_000 });
  failLookup = false;
  await panel.getByRole("button", { name: "Retry merge" }).click();
  await expect(panel.getByRole("status")).toContainText("Merge authorized");
  await expect(synchronize()).rejects.toThrow("Merge synchronization failed");
  expect(mergeRequests).toBe(1);
  await expect(panel.getByRole("button", { name: "Retry merge" })).toBeVisible({ timeout: 10_000 });
  await panel.getByRole("button", { name: "Retry merge" }).click();
  await expect(panel.getByRole("status")).toContainText("Merge authorized");
  failMerge = false;
  // Cancelling revokes the authorization, and reopening does not restore it.
  await call("PATCH", `/tasks/${task.id}`, { status: "CANCELLED" });
  await synchronize();
  expect(mergeRequests).toBe(1);
  expect((await call("GET", `/tasks/${task.id}`)).task.status).toBe("CANCELLED");
  await page.reload();
  await expect(panel.getByRole("status")).toContainText("Task cancelled");
  await expect(panel.getByRole("button")).toHaveCount(0);
  const reopenAndAuthorize = async (expectedStatus: string) => {
    await call("PATCH", `/tasks/${task.id}`, { status: "IN_REVIEW" });
    await page.reload();
    await expect(panel.getByRole("status")).toContainText("Awaiting human merge authorization");
    await panel.getByRole("button", { name: "Authorize merge" }).click();
    await expect(panel.getByRole("status")).toContainText(expectedStatus);
  };
  await reopenAndAuthorize("Merge authorized");
  // Cancelling while the worker makes its final pull request read still stops the merge.
  reads = 0;
  onFinalRead = () => call("PATCH", `/tasks/${task.id}`, { status: "CANCELLED" });
  await expect(synchronize()).rejects.toThrow("Merge synchronization failed");
  expect(reads).toBe(2);
  expect(mergeRequests).toBe(1);
  onFinalRead = null;
  await reopenAndAuthorize("Merge queue #1. Waiting for merge.");
  await synchronize();
  expect(mergeRequests).toBe(2);
  await expect(panel.getByRole("status")).toContainText("confirmed by GitHub", { timeout: 10_000 });
  await expect(panel.getByRole("button", { name: "Authorize merge" })).toHaveCount(0);
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("merge-gate.png"), fullPage: true });
});
