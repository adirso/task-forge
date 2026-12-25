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
  const call = async (method: string, url: string, data?: unknown, auth = token, idempotencyKey?: string) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${auth}`, ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) } });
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

/** A managed project with an active phase, plus a stand-in for the service. */
async function seedManaged(page: Page, request: APIRequestContext, prefix: string) {
  const f = await seedProject(request, await signIn(page), prefix);
  const [boss, builder, reviewer] = [await f.addAgent("Manager", false), await f.addAgent("Builder"), await f.addAgent("Reviewer")];
  await f.call("PATCH", `/projects/${f.project.id}`, { managementPolicy: { managerAgentId: boss.id, implementerAgentId: builder.id, reviewerAgentId: reviewer.id, maxActiveTasks: 1 } });
  const phase = (await f.call("GET", `/projects/${f.project.id}/phases`)).phases.find((item: { isActive: boolean }) => item.isActive) as { id: string; number: number };
  const managerToken = (await f.call("POST", `/users/${boss.id}/tokens`, { name: "Manager", permissions: ["task:orchestrate"] })).token as string;
  const task = async (title: string, input: object = {}) => (await f.call("POST", `/projects/${f.project.id}/tasks`, { title, status: "BACKLOG", phaseId: phase.id, ...input })).task as { id: string; number: number };
  const checkIn = () => f.call("GET", `/projects/${f.project.id}/management`, undefined, managerToken);
  const act = (id: string, input: object) => f.call("POST", `/tasks/${id}/management`, { expectedStatus: "BACKLOG", expectedAssigneeId: null, ...input }, managerToken);
  return { ...f, boss, builder, reviewer, phase, task, checkIn, act };
}

async function showsManaged(page: Page, request: APIRequestContext, prefix: string, shot: (name: string) => string) {
  const f = await seedManaged(page, request, prefix);
  const inside = await f.task("Inside the phase");
  const outside = await f.task("Outside the phase", { phaseId: null });
  const badge = page.getByRole("button", { name: /^Managed by One Above All/ });
  await page.goto(`/?project=${f.key}`);
  await expect(badge).toHaveText(/Not connected/);
  await f.checkIn();
  await page.reload();
  await expect(badge).toHaveText(/Running/);
  await badge.click();
  const details = page.getByRole("group", { name: "One Above All details" });
  for (const text of [f.builder.name, f.reviewer.name, `Phase ${f.phase.number}`]) await expect(details.getByText(text)).toBeVisible();
  await expect(details.getByText(/can interrupt the work/)).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: shot("management-badge") });
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await f.act(inside.id, { action: "HOLD", reason: "Needs a decision" });
  await page.reload();
  await expect(badge).toHaveText(/Needs attention/);

  const notice = page.getByRole("note").filter({ hasText: "One Above All is managing this task" });
  await page.goto(`/?project=${f.key}&task=${f.key}-${inside.number}`);
  await expect(notice).toHaveCount(0);
  await expect(page.getByRole("note").filter({ hasText: "Needs a decision" })).toBeVisible();
  await f.call("DELETE", `/tasks/${inside.id}/management/hold`);
  await page.reload();
  await expect(notice).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: shot("management-notice") });
  await page.goto(`/?project=${f.key}&task=${f.key}-${outside.number}`);
  await expect(page.getByRole("dialog").getByLabel("Task name")).toHaveValue("Outside the phase");
  await expect(notice).toHaveCount(0);

  await f.call("PATCH", `/projects/${f.project.id}`, { managementPolicy: null });
  await page.goto(`/?project=${f.key}`);
  await expect(page.getByRole("heading", { name: f.project.name })).toBeVisible();
  await expect(badge).toHaveCount(0);
  return f;
}

/** Answer the service's requests, first in the inbox and then on the task page. */
async function answersRequests(page: Page, request: APIRequestContext, prefix: string, shot: (name: string) => string) {
  const f = await seedManaged(page, request, prefix);
  const stuck = await f.task("Stuck task");
  const full = await f.task("Many fixes");
  await f.checkIn();
  const holdStuck = () => f.act(stuck.id, { action: "HOLD", reason: "The agent run failed 3 times and has no attempts left." });
  const useAllRuns = async (count: number) => { for (let index = 0; index < count; index += 1) { const { run } = await f.call("POST", `/tasks/${full.id}/runs`, { kind: "FIX" }); await f.call("POST", `/runs/${run.id}/interventions`, { action: "CANCEL", controlVersion: run.controlVersion }, undefined, `cancel-${run.id}`); } };
  await holdStuck();
  await useAllRuns(6);
  await f.act(full.id, { action: "REQUEST_RUNS" });

  await page.goto("/?view=inbox");
  const card = (title: string) => page.getByRole("article").filter({ hasText: f.key }).filter({ hasText: title });
  await expect(card("Stuck task")).toContainText("no attempts left");
  await expect(card("Many fixes")).toContainText("6 of 6");
  await card("Many fixes").scrollIntoViewIfNeeded();
  await noOverflow(page);
  await page.screenshot({ path: shot("management-inbox") });
  await card("Stuck task").getByRole("button", { name: "Let One Above All continue" }).click();
  await expect(card("Stuck task")).toHaveCount(0);
  await card("Many fixes").getByLabel("More runs").selectOption("3");
  await card("Many fixes").getByRole("button", { name: "Allow more runs" }).click();
  await expect(card("Many fixes")).toHaveCount(0);
  const limit = async () => (await f.checkIn()).management.tasks.find((item: { id: string }) => item.id === full.id).runLimit;
  expect(await limit()).toBe(9);

  await holdStuck();
  await page.goto(`/?project=${f.key}&task=${f.key}-${stuck.number}`);
  const notice = page.getByRole("dialog").getByRole("note");
  await expect(notice).toContainText("no attempts left");
  await page.screenshot({ path: shot("management-task-stuck") });
  await notice.getByRole("button", { name: "Let One Above All continue" }).click();
  await expect(notice).toContainText("One Above All is managing this task");

  await useAllRuns(3);
  await f.act(full.id, { action: "REQUEST_RUNS" });
  await page.goto(`/?project=${f.key}&task=${f.key}-${full.number}`);
  await notice.getByRole("button", { name: "Stop here" }).click();
  await expect(notice).toContainText("You stopped here");
  await noOverflow(page);
  await page.screenshot({ path: shot("management-task-stopped") });
  // The owner can still change their mind.
  await expect(notice.getByRole("button", { name: "Stop here" })).toHaveCount(0);
  await notice.getByRole("button", { name: "Allow more runs" }).click();
  await expect(notice).toContainText("One Above All is managing this task");
  expect(await limit()).toBe(11);
  await f.finish();
}

test.describe("workspace browser smoke", () => {
  test("a project owner turns One Above All on and off", async ({ page, request }, testInfo) => {
    await configure(page, request, "MG", (name) => testInfo.outputPath(`${name}.png`));
  });

  test("the owner answers One Above All in the inbox and on the task", async ({ page, request }, testInfo) => {
    await answersRequests(page, request, "MA", (name) => testInfo.outputPath(`${name}.png`));
  });

  test("a managed project and its tasks say so", async ({ page, request }, testInfo) => {
    const f = await showsManaged(page, request, "MB", (name) => testInfo.outputPath(`${name}.png`));
    const entry = page.getByRole("button", { name: new RegExp(`^${f.project.name}\\.`) });
    await expect(entry).toHaveAccessibleName(`${f.project.name}. Drag to reorder`);
    await f.call("PATCH", `/projects/${f.project.id}`, { managementPolicy: { managerAgentId: f.boss.id, implementerAgentId: f.builder.id, reviewerAgentId: f.reviewer.id, maxActiveTasks: 1 } });
    await page.reload();
    await expect(entry).toHaveAccessibleName(`${f.project.name}. Managed by One Above All. Drag to reorder`);
    await f.finish();
  });
});

test.describe("mobile workspace smoke", () => {
  test("One Above All is configurable at phone width", async ({ page, request }, testInfo) => {
    await configure(page, request, "MP", (name) => testInfo.outputPath(`${name}-phone.png`));
  });

  test("One Above All requests can be answered at phone width", async ({ page, request }, testInfo) => {
    await answersRequests(page, request, "MR", (name) => testInfo.outputPath(`${name}-phone.png`));
  });

  test("a managed project is recognizable at phone width", async ({ page, request }, testInfo) => {
    await (await showsManaged(page, request, "MN", (name) => testInfo.outputPath(`${name}-phone.png`))).finish();
  });
});
