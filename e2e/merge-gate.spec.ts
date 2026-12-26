import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const admin = { email: "demo@taskforge.local", password: "demo1234" };
const head = "a".repeat(40);
const pullRequestUrl = "https://github.com/example/merge/pull/1";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible({ timeout: 15_000 });
  return (await page.evaluate(() => localStorage.getItem("taskforge_token")))!;
}

/** Authorize a commit in the task, then play the Merge Worker: fail once, and confirm after a retry. */
async function mergeFromTask(page: Page, request: APIRequestContext, prefix: string, shot: string) {
  const adminToken = await signIn(page);
  const suffix = String(Date.now() % 1000000);
  const key = `${prefix}${suffix}`;
  const call = async (token: string, method: string, url: string, data?: unknown) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${token}` } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const { project } = await call(adminToken, "POST", "/projects", { key, name: `Merge QA ${suffix}`, description: "", color: "#6554C0" });
  const addAgent = async (name: string, permissions: string[]) => {
    const { user } = await call(adminToken, "POST", "/users/agents", { name: `${name} ${suffix}` });
    await call(adminToken, "POST", `/projects/${project.id}/members`, { userId: user.id });
    return (await call(adminToken, "POST", `/users/${user.id}/tokens`, { name, permissions })).token as string;
  };
  const reviewer = await addAgent("Reviewer", ["task:gate:approve"]);
  const worker = await addAgent("Merge Worker", ["task:gate:evidence", "task:merge"]);
  await call(adminToken, "PATCH", `/projects/${project.id}`, { reviewPolicy: { requireIndependentReview: false, requiredReviewerCount: 1, allowedReviewerAgentIds: [] } });
  const { task } = await call(adminToken, "POST", `/projects/${project.id}/tasks`, { title: "Merge from the task", status: "IN_REVIEW", pullRequestUrl, pullRequestState: "OPEN" });
  const evidence = (status: string) => call(worker, "PUT", `/tasks/${task.id}/gate`, { headSha: head, pullRequestUrl, baseRef: "main", requiredChecks: ["Quality"], checks: [{ name: "Quality", status, headSha: head }] });
  await evidence("PASS");

  await page.goto(`/?project=${key}`);
  await page.getByRole("button", { name: /Merge from the task/ }).first().click();
  const panel = page.getByRole("region", { name: "Merge", exact: true });
  await expect(panel.getByRole("status")).toHaveText("Not ready");
  await expect(panel.getByRole("button")).toHaveCount(0);

  await call(reviewer, "POST", `/tasks/${task.id}/gate/approve`, { headSha: head });
  await evidence("PENDING");
  await expect(panel.getByRole("status")).toHaveText("Checks running", { timeout: 10_000 });
  page.on("dialog", (dialog) => void dialog.accept());
  await panel.getByRole("button", { name: "Authorize merge" }).click();
  await expect(panel.getByRole("status")).toHaveText("Merge authorized");

  await evidence("PASS");
  await call(worker, "POST", `/tasks/${task.id}/gate/merge/start`, { headSha: head });
  await call(worker, "POST", `/tasks/${task.id}/gate/merge/result`, { outcome: "FAILED", headSha: head, reason: "NOT_MERGEABLE", detail: "Merge conflict" });
  await expect(panel.getByRole("status")).toHaveText("Merge failed", { timeout: 10_000 });
  await expect(panel.getByText(/Merge conflict/)).toBeVisible();
  await panel.getByRole("button", { name: "Retry merge" }).click();
  await expect(panel.getByRole("status")).toHaveText("Merge authorized");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  await call(worker, "POST", `/tasks/${task.id}/gate/merge/start`, { headSha: head });
  await call(worker, "POST", `/tasks/${task.id}/gate/merge/result`, { outcome: "MERGED", headSha: head, pullRequestUrl, mergeCommitSha: "b".repeat(40) });
  await expect(panel.getByRole("status")).toHaveText("Merged", { timeout: 10_000 });
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot });
  // The open form must not put the old state back.
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(panel).toHaveCount(0);
  expect((await call(adminToken, "GET", `/tasks/${task.id}`)).task.pullRequestState).toBe("MERGED");
  await call(adminToken, "POST", `/projects/${project.id}/archive`);
}

test.describe("workspace browser smoke", () => {
  test("an owner authorizes, retries and sees a confirmed merge", async ({ page, request }, testInfo) => {
    await mergeFromTask(page, request, "MG", testInfo.outputPath("merge-gate.png"));
  });
});

test.describe("mobile workspace smoke", () => {
  test("the merge panel fits a phone screen", async ({ page, request }, testInfo) => {
    await mergeFromTask(page, request, "MM", testInfo.outputPath("merge-gate.png"));
  });
});
