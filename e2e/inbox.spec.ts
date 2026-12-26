import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const admin = { email: "demo@taskforge.local", password: "demo1234" };

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible({ timeout: 15_000 });
  return (await page.evaluate(() => localStorage.getItem("taskforge_token")))!;
}

/** A project with one item of every inbox type, owned by the signed-in admin. */
async function seedInbox(request: APIRequestContext, token: string, prefix: string) {
  const suffix = String(Date.now() % 1000000);
  const key = `${prefix}${suffix}`;
  const call = async (auth: string, method: string, url: string, data?: unknown, idempotencyKey?: string) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${auth}`, ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const { project } = await call(token, "POST", "/projects", { key, name: `Inbox QA ${suffix}`, description: "Inbox browser fixture", color: "#6554C0" });
  await call(token, "PATCH", `/projects/${project.id}`, { availableStatuses: ["TODO", "IN_PROGRESS", "APPROVED", "PENDING_DECISION", "DONE"], defaultStatus: "TODO" });
  const { user: agent } = await call(token, "POST", "/users/agents", { name: `Inbox agent ${suffix}` });
  await call(token, "POST", `/projects/${project.id}/members`, { userId: agent.id, role: "MEMBER" });
  await call(token, "PATCH", `/users/${agent.id}/webhook`, { webhookUrl: "https://agent.example/agents/codex" });
  const agentToken = (await call(token, "POST", `/users/${agent.id}/tokens`, { name: "Inbox browser token" })).token;
  const task = async (title: string, status = "IN_PROGRESS") => (await call(token, "POST", `/projects/${project.id}/tasks`, { title, status })).task;
  const run = async (taskId: string) => {
    const created = (await call(token, "POST", `/tasks/${taskId}/runs`, { kind: "IMPLEMENTATION" })).run;
    return (await call(agentToken, "POST", `/runs/${created.id}/claim`, { leaseMs: 600_000 })).run;
  };
  const question = await task("Choose the deployment region");
  const questionRun = await run(question.id);
  const ask = () => call(agentToken, "POST", `/runs/${questionRun.id}/interventions`, { action: "REQUEST_INPUT", controlVersion: questionRun.controlVersion, input: "Should the new service run in eu-west-1 or us-east-1? Both are provisioned; latency favours Europe." }, `ask-${questionRun.id}`);
  const plan = await task("Break down the billing migration");
  await call(agentToken, "POST", `/tasks/${plan.id}/plans`, { sourceRunId: (await run(plan.id)).id, summary: "Split the migration into a schema change, a backfill and a cut-over.", items: [{ key: "a", title: "Schema change", description: "", definitionOfDone: "Migrated", priority: "HIGH", type: "FEATURE", estimatePoints: 3, dependencyKeys: [] }] }, `plan-${plan.id}`);
  await task("Ship the new login screen", "APPROVED");
  await task("Pick an email provider", "PENDING_DECISION");
  const failed = await task("Upgrade the build image");
  const failedRun = await run(failed.id);
  await call(agentToken, "POST", `/runs/${failedRun.id}/complete`, { status: "FAILED", controlVersion: failedRun.controlVersion, error: "npm ci exited with code 1" });
  return { key, question, questionRun, ask, runs: async () => (await call(token, "GET", `/tasks/${question.id}/runs`)).runs, finish: () => call(token, "POST", `/projects/${project.id}/archive`) };
}

async function expectEveryItem(page: Page, key: string) {
  const items = page.getByRole("article").filter({ hasText: key });
  await expect(items).toHaveCount(5);
  for (const reason of ["waiting for your answer", "needs your approval", "waiting for your merge decision", "waiting for a decision", "run failed"]) await expect(items.filter({ hasText: reason })).toHaveCount(1);
  return items;
}

async function answerInPlace(page: Page, key: string) {
  const question = page.getByRole("article").filter({ hasText: key }).filter({ hasText: "Choose the deployment region" });
  const send = question.getByRole("button", { name: "Answer & resume" });
  await expect(send).toBeDisabled();
  await question.getByRole("textbox").fill("Use eu-west-1.");
  await send.click();
  await expect(question).toHaveCount(0);
}

test.describe("workspace browser smoke", () => {
  test("inbox lists what is waiting, answers a question in place, and links to the task", async ({ page, request }, testInfo) => {
    const fixture = await seedInbox(request, await signIn(page), "IN");
    await fixture.ask();
    await page.goto("/?view=inbox");
    await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
    const items = await expectEveryItem(page, fixture.key);
    await page.screenshot({ path: testInfo.outputPath("inbox-desktop.png") });

    await answerInPlace(page, fixture.key);
    expect((await fixture.runs())[0]).toMatchObject({ status: "PENDING", controlState: "ACTIVE", inputResponse: "Use eu-west-1." });
    await expect(items).toHaveCount(4);

    await items.filter({ hasText: "Pick an email provider" }).getByRole("link").click();
    await expect(page.getByRole("dialog").getByLabel("Task name")).toHaveValue("Pick an email provider");
    await expect(page).toHaveURL(new RegExp(`project=${fixture.key}.*task=${fixture.key}-`));

    await page.goto("/");
    await page.getByRole("button", { name: /^Needs you/ }).first().click();
    await expect(page).toHaveURL(/view=inbox/);
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Needs you" })).toHaveCount(0);
    await fixture.finish();
  });

  test("an open workspace learns about a new question without reloading", async ({ page, request }) => {
    const fixture = await seedInbox(request, await signIn(page), "IP");
    await page.clock.install();
    await page.goto("/?view=inbox");
    const items = page.getByRole("article").filter({ hasText: fixture.key });
    await expect(items).toHaveCount(4);
    await fixture.ask();
    await page.clock.fastForward(31_000);
    await expect(items).toHaveCount(5);
    await page.getByRole("button", { name: /^Notifications, \d+ unread/ }).first().click();
    await expect(page.locator(".notification-item").filter({ hasText: `${fixture.key}-` }).filter({ hasText: "An agent needs your answer" })).toHaveCount(1);
    await fixture.finish();
  });
});

test.describe("workspace browser smoke", () => {
  test("a finished phase shows a summary and lets the owner start the next one", async ({ page, request }) => {
    const headers = { authorization: `Bearer ${await signIn(page)}` };
    const send = async (method: string, url: string, data?: unknown) => {
      const response = await request.fetch(`/api${url}`, { method, data, headers });
      expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
      return response.status() === 204 ? null : response.json();
    };
    const key = `PH${Date.now() % 1000000}`;
    const { project } = await send("POST", "/projects", { key, name: `Phase QA ${key}`, description: "" });
    await send("POST", `/projects/${project.id}/phases`, { number: 2, goal: "Launch week" });
    const { task } = await send("POST", `/projects/${project.id}/tasks`, { title: "Last task", status: "TODO" });
    const card = page.getByRole("article", { name: new RegExp(`Phase complete: ${key} Phase 1`) });
    await page.goto("/?view=inbox");
    await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
    await expect(card).toHaveCount(0);
    await send("PATCH", `/tasks/${task.id}`, { status: "DONE" });
    await page.reload();
    await expect(card).toContainText("Tasks shipped1");
    await expect(card).toContainText("CostUnknown");
    await card.getByRole("button", { name: "Start Phase 2" }).click();
    await expect(card).toHaveCount(0);
    const { phases } = await send("GET", `/projects/${project.id}/phases`);
    expect(phases.find((phase: { isActive: boolean }) => phase.isActive).number).toBe(2);
    await send("POST", `/projects/${project.id}/archive`);
  });
});

test.describe("mobile workspace smoke", () => {
  test("inbox is reachable and usable at phone width", async ({ page, request }, testInfo) => {
    const fixture = await seedInbox(request, await signIn(page), "IM");
    await fixture.ask();
    await page.reload();
    await page.locator(".mobile-topbar").getByRole("button", { name: /^Needs you, \d+ waiting/ }).click();
    await expectEveryItem(page, fixture.key);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    for (const control of await page.getByRole("article").filter({ hasText: fixture.key }).locator("a, button, textarea").all()) {
      const box = (await control.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      expect(box.height).toBeGreaterThanOrEqual(40);
    }
    await page.screenshot({ path: testInfo.outputPath("inbox-phone.png") });
    await answerInPlace(page, fixture.key);
    expect((await fixture.runs())[0]).toMatchObject({ status: "PENDING", controlState: "ACTIVE" });
    await fixture.finish();
  });
});
