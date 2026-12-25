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

async function seedProject(request: APIRequestContext, token: string, prefix: string) {
  const suffix = String(Date.now() % 1000000);
  const key = `${prefix}${suffix}`;
  const call = async (method: string, url: string, data?: unknown, auth = token) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${auth}` } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const { project } = await call("POST", "/projects", { key, name: `Managed QA ${suffix}`, description: "", color: "#6554C0" });
  const addAgent = async (name: string, webhook = true) => {
    const { user } = await call("POST", "/users/agents", { name: `${name} ${suffix}` });
    await call("POST", `/projects/${project.id}/members`, { userId: user.id, role: "MEMBER" });
    if (webhook) await call("PATCH", `/users/${user.id}/webhook`, { webhookUrl: "https://agent.example/agents/codex" });
    return user as { id: string; name: string };
  };
  return { key, project, call, addAgent, finish: () => call("POST", `/projects/${project.id}/archive`) };
}

async function openSettings(page: Page, key: string) {
  await page.goto(`/?project=${key}`);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  return page.getByRole("dialog");
}

const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

async function configure(page: Page, request: APIRequestContext, prefix: string, shot: (name: string) => string) {
  const f = await seedProject(request, await signIn(page), prefix);
  const boss = await f.addAgent("Manager", false);
  const builder = await f.addAgent("Builder");
  let settings = await openSettings(page, f.key);
  const toggle = () => settings.getByLabel("Manage this project with One Above All");
  await expect(toggle()).toBeDisabled();
  await expect(settings.getByText(/Add at least three agents/)).toBeVisible();

  const reviewer = await f.addAgent("Reviewer");
  settings = await openSettings(page, f.key);
  await expect(toggle()).not.toBeChecked();
  await toggle().check();
  await settings.getByLabel("One Above All manager").selectOption({ label: boss.name });
  await settings.getByLabel("One Above All implementer").selectOption({ label: builder.name });
  // One agent cannot hold two roles.
  await expect(settings.getByLabel("One Above All reviewer").getByRole("option", { name: builder.name })).toHaveAttribute("disabled");
  await settings.getByRole("button", { name: "Save changes" }).click();
  await expect(settings).toBeVisible();
  await settings.getByLabel("One Above All reviewer").selectOption({ label: reviewer.name });
  await settings.getByLabel("One Above All tasks at once").fill("2");
  await settings.getByLabel("One Above All tasks at once").scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot("management-settings") });
  await noOverflow(page);
  await settings.getByRole("button", { name: "Save changes" }).click();
  await expect(settings).toHaveCount(0);
  const policy = async () => (await f.call("GET", `/projects/${f.project.id}`)).project.managementPolicy;
  expect(await policy()).toEqual({ managerAgentId: boss.id, implementerAgentId: builder.id, reviewerAgentId: reviewer.id, maxActiveTasks: 2 });

  // The API's reason is shown when related settings no longer fit.
  settings = await openSettings(page, f.key);
  await expect(settings.getByLabel("One Above All reviewer")).toHaveValue(reviewer.id);
  await settings.getByLabel("Escalate fix runs").check();
  await settings.getByLabel("Escalation agent").selectOption({ label: reviewer.name });
  await settings.getByRole("button", { name: "Save changes" }).click();
  await expect(settings.getByText("The One Above All reviewer cannot also be the escalation agent")).toBeVisible();
  await settings.getByLabel("Escalate fix runs").uncheck();
  await toggle().uncheck();
  await settings.getByRole("button", { name: "Save changes" }).click();
  await expect(settings).toHaveCount(0);
  expect(await policy()).toBeNull();
  await f.finish();
}

test.describe("workspace browser smoke", () => {
  test("a project owner turns One Above All on and off", async ({ page, request }, testInfo) => {
    await configure(page, request, "MG", (name) => testInfo.outputPath(`${name}.png`));
  });
});

test.describe("mobile workspace smoke", () => {
  test("One Above All is configurable at phone width", async ({ page, request }, testInfo) => {
    await configure(page, request, "MP", (name) => testInfo.outputPath(`${name}-phone.png`));
  });
});
