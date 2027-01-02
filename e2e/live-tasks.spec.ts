import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const admin = { email: "demo@taskforge.local", password: "demo1234" };

async function openProject(page: Page, request: APIRequestContext, prefix: string) {
  await page.goto("/");
  await page.getByLabel("Email address").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible({ timeout: 15_000 });
  const token = (await page.evaluate(() => localStorage.getItem("taskforge_token")))!;
  const suffix = String(Date.now() % 1000000);
  const key = `${prefix}${suffix}`;
  const call = async (method: string, url: string, data?: unknown) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${token}` } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const { project } = await call("POST", "/projects", { key, name: `Live QA ${suffix}`, description: "", color: "#6554C0" });
  await call("PATCH", `/projects/${project.id}`, { availableStatuses: ["TODO", "IN_PROGRESS", "DONE", "CANCELLED"], defaultStatus: "TODO", hiddenEmptyStatuses: ["CANCELLED"] });
  const addTask = async (title: string, input: object = {}) => (await call("POST", `/projects/${project.id}/tasks`, { title, status: "TODO", ...input })).task as { id: string; phaseId: string };
  const tasksPath = `/api/projects/${project.id}/tasks`;
  let requests = 0;
  page.on("request", (sent) => { if (sent.method() === "GET" && new URL(sent.url()).pathname === tasksPath) requests++; });
  return {
    key, project, call, addTask,
    tasksUrl: (url: URL) => url.pathname === tasksPath,
    requests: () => requests,
    move: (id: string, status: string) => call("PATCH", `/tasks/${id}`, { status }),
    open: async (view: string) => { await page.clock.install(); await page.goto(`/?project=${key}&view=${view}`); },
    finish: () => call("POST", `/projects/${project.id}/archive`),
  };
}

const column = (page: Page, name: string) => page.getByRole("region", { name: `${name} tasks` });
const card = (page: Page, columnName: string, title: string) => column(page, columnName).getByRole("button", { name: new RegExp(title) });

async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

test.describe("workspace browser smoke", () => {
  test("the open board and list follow agents and keep the phase, filters, and scroll position", async ({ page, request }) => {
    const f = await openProject(page, request, "LB");
    const first = await f.addTask("Agent work");
    const { phase } = await f.call("POST", `/projects/${f.project.id}/phases`, { number: 7, goal: "Later work", isActive: false });
    const later = await f.addTask("Later agent work", { phaseId: phase.id });
    for (let index = 0; index < 25; index++) await f.addTask(`Later filler ${index}`, { phaseId: phase.id });
    await f.open("board&phase=7");
    await page.getByPlaceholder("Search tasks…").fill("later");
    await expect(card(page, "To do", "Later agent work")).toBeVisible();
    const visibleCard = card(page, "To do", "Later filler 15");
    await visibleCard.scrollIntoViewIfNeeded();
    const position = (await visibleCard.boundingBox())!;
    await expect(card(page, "To do", "Later agent work")).not.toBeInViewport();

    await f.move(later.id, "IN_PROGRESS");
    await page.clock.fastForward(30_000);
    await expect(card(page, "In progress", "Later agent work")).toHaveCount(1);
    await expect(page).toHaveURL(/phase=7/);
    await expect(page.getByPlaceholder("Search tasks…")).toHaveValue("later");
    await expect(page.getByRole("button", { name: /Agent work$/ }).filter({ hasNotText: "Later" })).toHaveCount(0);
    expect(Math.abs((await visibleCard.boundingBox())!.y - position.y)).toBeLessThan(1);

    await page.getByPlaceholder("Search tasks…").fill("agent work");
    await page.getByRole("button", { name: "List", exact: true }).click();
    const row = page.getByRole("row").filter({ hasText: "Agent work" }).filter({ hasNotText: "Later" });
    await expect(row).toContainText("To do");
    const fresh = await f.call("POST", `/projects/${f.project.id}/phases`, { number: 8, goal: "Created meanwhile", isActive: false });
    await f.call("PATCH", `/tasks/${first.id}`, { status: "DONE", phaseId: fresh.phase.id });
    await page.clock.fastForward(30_000);
    await expect(row).toContainText("Done");
    await expect(page.getByText("Created meanwhile")).toBeVisible();
    await f.finish();
  });

  test("a hidden tab asks for nothing and catches up when it is shown again", async ({ page, request }) => {
    const f = await openProject(page, request, "LH");
    const task = await f.addTask("Agent work");
    await f.open("board");
    await expect(card(page, "To do", "Agent work")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await setHidden(page, true);
    const before = f.requests();
    await f.move(task.id, "DONE");
    await page.clock.runFor(120_000);
    expect(f.requests()).toBe(before);
    await setHidden(page, false);
    await expect(card(page, "Done", "Agent work")).toBeVisible();
    await f.finish();
  });

  test("a refresh waits for a drag and its save, then shows both changes", async ({ page, request }) => {
    const f = await openProject(page, request, "LD");
    const other = await f.addTask("Agent work");
    await f.addTask("Dragged work");
    await f.open("board");
    await expect(card(page, "To do", "Dragged work")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await card(page, "To do", "Dragged work").hover();
    await page.mouse.down();
    await column(page, "In progress").hover();
    await column(page, "In progress").hover();
    const before = f.requests();
    await f.move(other.id, "DONE");
    await page.clock.runFor(45_000);
    expect(f.requests()).toBe(before);
    await expect(card(page, "To do", "Agent work")).toBeVisible();

    let save!: () => void;
    const saving = new Promise<void>((resolve) => { save = resolve; });
    await page.route("**/api/tasks/*", async (route) => { if (route.request().method() === "PATCH") await saving; await route.fallback(); });
    await page.mouse.up();
    await expect(card(page, "In progress", "Dragged work")).toBeVisible();
    await page.clock.runFor(45_000);
    expect(f.requests()).toBe(before);
    await expect(card(page, "In progress", "Dragged work")).toBeVisible();
    save();
    await expect(card(page, "Done", "Agent work")).toBeVisible();
    await expect(card(page, "In progress", "Dragged work")).toBeVisible();
    await f.finish();
  });

  test("a refresh keeps unsaved edits in an open task", async ({ page, request }) => {
    const f = await openProject(page, request, "LE");
    const task = await f.addTask("Agent work");
    await f.open("board");
    await card(page, "To do", "Agent work").click();
    const name = page.getByRole("dialog").getByLabel("Task name");
    await name.fill("My unsaved title");
    await f.move(task.id, "DONE");
    await page.clock.fastForward(30_000);
    await expect(column(page, "Done").getByText("Agent work")).toHaveCount(1);
    await expect(name).toHaveValue("My unsaved title");
    await f.finish();
  });

  test("a late response or a failed refresh leaves the newest tasks on screen", async ({ page, request }) => {
    const f = await openProject(page, request, "LR");
    const task = await f.addTask("Agent work");
    await f.open("board");
    await expect(card(page, "To do", "Agent work")).toBeVisible();
    await page.waitForLoadState("networkidle");

    let deliver!: () => void;
    const late = new Promise<void>((resolve) => { deliver = resolve; });
    let held!: () => void;
    const captured = new Promise<void>((resolve) => { held = resolve; });
    await page.route(f.tasksUrl, async (route) => {
      const response = await route.fetch();
      held(); await late;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.clock.runFor(15_000);
    await captured;
    await f.move(task.id, "IN_PROGRESS");
    await page.clock.runFor(15_000);
    await expect(card(page, "In progress", "Agent work")).toBeVisible();
    const delivered = page.waitForResponse((response) => f.tasksUrl(new URL(response.url())));
    deliver();
    await (await delivered).finished();
    await page.clock.runFor(100);
    await expect(card(page, "In progress", "Agent work")).toBeVisible();

    await page.route(f.tasksUrl, (route) => route.abort());
    const failed = page.waitForEvent("requestfailed", (sent) => f.tasksUrl(new URL(sent.url())));
    await page.clock.runFor(15_000);
    await failed;
    await expect(card(page, "In progress", "Agent work")).toBeVisible();
    await page.unroute(f.tasksUrl);
    await f.move(task.id, "DONE");
    await page.clock.runFor(15_000);
    await expect(card(page, "Done", "Agent work")).toBeVisible();
    await f.finish();
  });
});
