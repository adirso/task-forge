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

/** Configure escalation in settings, request a fix, and check the task explains it. */
async function escalate(page: Page, request: APIRequestContext, prefix: string, shot: (name: string) => string) {
  const token = await signIn(page);
  const suffix = String(Date.now() % 1000000);
  const key = `${prefix}${suffix}`;
  const call = async (method: string, url: string, data?: unknown) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${token}` } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const { project } = await call("POST", "/projects", { key, name: `Escalation QA ${suffix}`, description: "", color: "#6554C0" });
  const agents = [];
  for (const name of ["Quick agent", "Strong agent"]) {
    const { user } = await call("POST", "/users/agents", { name: `${name} ${suffix}` });
    await call("POST", `/projects/${project.id}/members`, { userId: user.id, role: "MEMBER" });
    await call("PATCH", `/users/${user.id}/webhook`, { webhookUrl: "https://agent.example/agents/codex" });
    agents.push(user);
  }
  const { task } = await call("POST", `/projects/${project.id}/tasks`, { title: "Escalated work", status: "IN_REVIEW", assigneeId: agents[0].id, branch: "agent/e2e" });

  await page.goto(`/?project=${key}`);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const settings = page.getByRole("dialog");
  const toggle = settings.getByLabel("Escalate fix runs");
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await settings.getByRole("button", { name: "Save changes" }).click();
  await expect(settings.getByText("Choose an escalation agent, a model, or both")).toBeVisible();
  await settings.getByLabel("Escalation agent").selectOption({ label: `Strong agent ${suffix}` });
  await settings.getByLabel("Escalation model").fill("strong-1");
  await settings.getByLabel("Escalation model").scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot("escalation-settings") });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await settings.getByRole("button", { name: "Save changes" }).click();
  await expect(settings).toHaveCount(0);

  await call("PATCH", `/tasks/${task.id}`, { status: "FIX_NEEDED" });
  await page.goto(`/?project=${key}&task=${key}-${task.number}`);
  await page.getByRole("dialog").getByRole("tab", { name: /^Agents/ }).click();
  const run = page.getByRole("article").filter({ hasText: "FIX" });
  await expect(run.getByText(`Escalated to Strong agent ${suffix}`)).toBeVisible();
  await expect(run.getByText("Model strong-1 requested")).toBeVisible();
  await expect(run.getByText(/Review requested changes 1 time;/)).toBeVisible();
  await page.screenshot({ path: shot("escalation-run") });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await call("POST", `/projects/${project.id}/archive`);
}

test.describe("workspace browser smoke", () => {
  test("a project escalates fix runs and the task explains why", async ({ page, request }, testInfo) => {
    await escalate(page, request, "ES", (name) => testInfo.outputPath(`${name}.png`));
  });
});

test.describe("mobile workspace smoke", () => {
  test("fix escalation is configurable and visible at phone width", async ({ page, request }, testInfo) => {
    await escalate(page, request, "EM", (name) => testInfo.outputPath(`${name}.png`));
  });
});
