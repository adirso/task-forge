import { expect, test } from "@playwright/test";

for (const mobile of [false, true]) {
  test(`${mobile ? "mobile workspace smoke" : "workspace browser smoke"}: an owner manages agent budgets and sees recorded usage`, async ({ page, request }) => {
    const login = await (await request.post("/api/auth/login", { data: { email: "demo@taskforge.local", password: "demo1234" } })).json();
    const admin = { authorization: `Bearer ${login.token}` };
    const stamp = `${Date.now()}${mobile ? 1 : 0}`;
    const key = `B${stamp.slice(-6)}`;
    const { project } = await (await request.post("/api/projects", { headers: admin, data: { name: `Budgets ${stamp}`, key, description: "Budget checks" } })).json();
    const { user: agent } = await (await request.post("/api/users/agents", { headers: admin, data: { name: `Budget agent ${stamp}` } })).json();
    const { token } = await (await request.post(`/api/users/${agent.id}/tokens`, { headers: admin, data: { name: "e2e", expiresInDays: 1 } })).json();
    expect((await request.post(`/api/projects/${project.id}/members`, { headers: admin, data: { userId: agent.id } })).status()).toBe(204);
    const { task } = await (await request.post(`/api/projects/${project.id}/tasks`, { headers: admin, data: { title: "Tracked task", assigneeId: agent.id } })).json();
    const { run } = await (await request.post(`/api/tasks/${task.id}/runs`, { headers: admin, data: { kind: "IMPLEMENTATION" } })).json();
    const asAgent = { authorization: `Bearer ${token}` };
    expect((await request.post(`/api/runs/${run.id}/claim`, { headers: asAgent, data: { leaseMs: 60_000 } })).ok()).toBe(true);
    expect((await request.post(`/api/runs/${run.id}/usage`, { headers: asAgent, data: { eventId: "one", provider: "codex", model: "m", inputTokens: 900, outputTokens: 100, runtimeMs: 65_000 } })).status()).toBe(201);

    await page.goto("/");
    await page.getByLabel("Email address").fill("demo@taskforge.local");
    await page.getByLabel("Password").fill("demo1234");
    await page.getByRole("button", { name: /continue/i }).click();
    await expect(page.getByLabel("Email address")).toBeHidden();
    await page.goto(`/?project=${key}`);
    await page.getByRole("button", { name: "Dashboard", exact: true }).click();
    const section = page.getByRole("region", { name: "Agent usage and budgets" });
    await expect(section.getByText("1,000", { exact: true })).toBeVisible();
    await expect(section.getByText("Unavailable")).toHaveCount(2);

    await section.getByRole("button", { name: "Add budget" }).click();
    await section.getByRole("button", { name: "Save budget" }).click();
    await expect(section.getByRole("alert")).toHaveText("Set at least one limit above zero.");
    await section.getByLabel("Applies to").selectOption("TASK");
    await section.getByLabel("When a limit is reached").selectOption("BLOCK");
    await section.getByLabel("Tokens", { exact: true }).fill("1000");
    await section.getByLabel("Cost (USD)").fill("2.5");
    if (process.env.SHOT_DIR) await section.screenshot({ path: `${process.env.SHOT_DIR}/budget-form-${mobile ? "mobile" : "desktop"}.png` });
    await section.getByRole("button", { name: "Save budget" }).click();
    const name = `${key}-${task.number}: Tracked task`;
    const budget = section.getByRole("list", { name: "Budgets" }).getByRole("listitem");
    await expect(budget).toContainText("Block · Limit reached");
    await expect(budget).toContainText("1,000 of 1,000");
    await expect(budget).toContainText("Unavailable of $2.50");
    await expect(budget).toContainText("1 attempt did not report this");
    expect((await request.post(`/api/tasks/${task.id}/runs`, { headers: admin, data: { kind: "REVIEW" } })).status()).toBe(400);
    expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    if (process.env.SHOT_DIR) await section.screenshot({ path: `${process.env.SHOT_DIR}/budgets-${mobile ? "mobile" : "desktop"}.png` });

    await budget.getByRole("button", { name: `Edit budget for ${name}` }).click();
    await expect(section.getByLabel("Tokens", { exact: true })).toHaveValue("1000");
    await section.getByLabel("Tokens", { exact: true }).fill("5000");
    await section.getByRole("button", { name: "Save budget" }).click();
    await expect(budget).toContainText("1,000 of 5,000");
    await expect(budget).not.toContainText("Limit reached");
    page.once("dialog", (dialog) => dialog.accept());
    await budget.getByRole("button", { name: `Remove budget for ${name}` }).click();
    await expect(section.getByText("No budgets set.")).toBeVisible();
  });
}
