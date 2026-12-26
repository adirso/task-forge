import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

async function signIn(page: Page, address = "/") {
  await page.goto(address);
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator("main.workspace")).toBeVisible({ timeout: 15_000 });
}

/** A project with a phase that is not the active one, and tasks in it. */
async function createFixture(page: Page, request: APIRequestContext, prefix: string) {
  const token = await page.evaluate(() => localStorage.getItem("taskforge_token"));
  const call = async (method: string, url: string, data?: unknown) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${token}` } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const key = `${prefix}${Date.now() % 1000000}`;
  const { project } = await call("POST", "/projects", { key, name: `History ${key}`, description: "", color: "#6554C0" });
  const { phase } = await call("POST", `/projects/${project.id}/phases`, { number: 7, goal: "Later work" });
  for (const task of [{ title: "Walk back" }, { title: "Stay put" }, { title: "Walk on", status: "IN_PROGRESS" }]) await call("POST", `/projects/${project.id}/tasks`, { ...task, phaseId: phase.id });
  return { key, name: project.name as string, phase: String(phase.number), archive: () => call("POST", `/projects/${project.id}/archive`) };
}

const taskSheet = (page: Page) => page.getByRole("dialog");
const projectTab = (page: Page, name: string) => page.locator(".project-tabs").getByRole("button", { name, exact: true });
const address = (page: Page) => { const url = new URL(page.url()); return url.search; };

/** `listItem` is what opens a task from List: a table row on wide screens, a card button on phones. */
async function backClosesTask(page: Page, request: APIRequestContext, prefix: string, listItem: "row" | "button") {
  await signIn(page);
  const { key, name, phase, archive } = await createFixture(page, request, prefix);
  await page.goto(`/?project=${key}&view=board&phase=${phase}`);
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await page.getByPlaceholder("Search tasks…").fill("Walk");
  const board = address(page);

  await page.getByRole("button", { name: /Walk back/ }).click();
  await expect(taskSheet(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`task=${key}-1`));
  await page.goBack();
  await expect(taskSheet(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name })).toBeVisible();
  expect(address(page)).toBe(board);
  await expect(page.getByPlaceholder("Search tasks…")).toHaveValue("Walk");
  await expect(page.getByRole("button", { name: /Stay put/ })).toHaveCount(0);
  await page.goForward();
  await expect(taskSheet(page)).toBeVisible();
  await page.goBack();
  await expect(taskSheet(page)).toHaveCount(0);

  await projectTab(page, "List").click();
  await page.getByRole(listItem, { name: /Walk back/ }).click();
  await expect(taskSheet(page)).toBeVisible();
  await page.goBack();
  await expect(taskSheet(page)).toHaveCount(0);
  await expect(projectTab(page, "List")).toHaveClass(/active/);
  await page.goBack();
  await expect(projectTab(page, "Board")).toHaveClass(/active/);
  expect(address(page)).toBe(board);

  // The new-task sheet has no address, but it is still one step: Back closes it and Forward reopens it as it started.
  const status = taskSheet(page).getByLabel("Task status");
  const title = taskSheet(page).getByLabel("Task name");
  await projectTab(page, "Phases").click();
  await projectTab(page, "Board").click();
  await page.getByRole("region", { name: "In progress tasks" }).getByRole("button", { name: "Add task" }).click();
  await expect(status).toHaveValue("IN_PROGRESS");
  await title.fill("Unsaved draft");
  await page.goBack();
  await expect(taskSheet(page)).toHaveCount(0);
  await page.goForward();
  await expect(status).toHaveValue("IN_PROGRESS");
  await expect(title).toHaveValue("");
  // After a reload the project has to load again before its sheet can show.
  await page.reload();
  await expect(status).toHaveValue("IN_PROGRESS");
  await page.goBack();
  await expect(taskSheet(page)).toHaveCount(0);
  await expect(projectTab(page, "Board")).toHaveClass(/active/);
  await page.goBack();
  await expect(projectTab(page, "Phases")).toHaveClass(/active/);

  // Closing the sheet by hand steps back too, so there is never a second Board entry in either direction.
  await projectTab(page, "Board").click();
  await page.getByRole("button", { name: "Create task" }).first().click();
  await taskSheet(page).getByRole("button", { name: "Cancel" }).click();
  await expect(taskSheet(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.history.state)).toEqual({});
  await page.goForward();
  await expect(title).toHaveValue("");
  // A task opened over the sheet does not leave its details in the sheet on the way back.
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Search all tasks" });
  await search.getByRole("textbox").fill("Walk back");
  await search.getByRole("button", { name: new RegExp(`${key}-1`) }).click();
  await expect(title).toHaveValue("Walk back");
  await page.goBack();
  await expect(title).toHaveValue("");
  await page.goBack();
  await expect(taskSheet(page)).toHaveCount(0);
  await page.goBack();
  await expect(projectTab(page, "Phases")).toHaveClass(/active/);
  await archive();
}

test.describe("workspace browser smoke", () => {
  test("Back closes a task and keeps the project view and filters", async ({ page, request }) => {
    await backClosesTask(page, request, "HD", "row");
  });

  test("Back and Forward restore Home, projects, Settings, and the inbox", async ({ page, request }) => {
    await signIn(page);
    const { name, archive } = await createFixture(page, request, "HN");
    await page.goto("/");
    const sidebar = page.locator(".sidebar").first();
    const home = page.locator(".dashboard-fab-area");
    const heading = page.getByRole("heading", { name });
    await expect(home).toBeVisible();
    const start = await page.evaluate(() => window.history.length);

    await sidebar.getByRole("button", { name: new RegExp(name) }).click();
    await expect(page).toHaveURL(/project=HN/);
    await sidebar.getByRole("button", { name: "Settings" }).click();
    await expect(page).toHaveURL(/settings=account/);
    await page.getByRole("button", { name: "Appearance" }).click();
    await expect(page).toHaveURL(/settings=appearance/);
    await sidebar.getByRole("button", { name: /Needs you/ }).click();
    await expect(page).toHaveURL(/view=inbox/);
    // Each screen is one entry; a settings tab is not a screen of its own.
    expect(await page.evaluate(() => window.history.length)).toBe(start + 3);

    await page.goBack();
    await expect(page).toHaveURL(/settings=appearance/);
    await expect(page.getByRole("button", { name: "Appearance" })).toHaveAttribute("aria-current", "page");
    await page.goBack();
    await expect(heading).toBeVisible();
    await page.goBack();
    await expect(home).toBeVisible();
    expect(address(page)).toBe("");
    await page.goForward();
    await expect(heading).toBeVisible();
    await page.goForward();
    await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();

    // A project that is still loading does not take over after going Back.
    await page.goBack();
    await expect(heading).toBeVisible();
    await page.goBack();
    await expect(home).toBeVisible();
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/projects/*/tasks?**", async (route) => { await held; await route.fallback(); });
    const requested = page.waitForRequest("**/api/projects/*/tasks?**");
    await page.goForward();
    await requested;
    await page.goBack();
    const late = page.waitForResponse("**/api/projects/*/tasks?**");
    release();
    await (await late).finished();
    await page.unroute("**/api/projects/*/tasks?**");
    await expect(home).toBeVisible();
    await expect(heading).toHaveCount(0);
    expect(address(page)).toBe("");
    await archive();
  });

  test("deep links open after signing in and support Back", async ({ page, request }) => {
    await signIn(page);
    const { key, name, archive } = await createFixture(page, request, "HL");
    await page.evaluate(() => localStorage.removeItem("taskforge_token"));
    await signIn(page, `/?task=${key}-1`);
    await expect(taskSheet(page)).toBeVisible();
    await expect(page).toHaveURL((url) => url.searchParams.get("project") === key && url.searchParams.get("task") === `${key}-1`);
    await taskSheet(page).getByRole("button", { name: "Cancel" }).click();
    await expect(taskSheet(page)).toHaveCount(0);
    await page.goBack();
    await expect(taskSheet(page)).toBeVisible();

    for (const [link, shown] of [["/?settings=appearance", page.getByRole("button", { name: "Appearance" })], ["/?view=inbox", page.getByRole("heading", { name: "Needs you" })], [`/?project=${key}&view=list`, page.getByRole("heading", { name })]] as const) {
      await page.goto(link);
      await expect(shown).toBeVisible();
      await page.locator(".sidebar").first().getByRole("button", { name: link.includes("inbox") ? "Settings" : /Needs you/ }).click();
      await expect(page).toHaveURL(link.includes("inbox") ? /settings=/ : /view=inbox/);
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(link.slice(2).replace("?", "\\?")));
      await expect(shown).toBeVisible();
    }
    await archive();
  });
});

test.describe("mobile workspace smoke", () => {
  test("the Back gesture closes a task and keeps the project view and filters", async ({ page, request }) => {
    await backClosesTask(page, request, "HM", "button");
  });

  test("the status bar matches the top bar and the app is installable", async ({ page, request }) => {
    await signIn(page);
    const barColor = await page.locator(".mobile-topbar").evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(barColor).toBe("rgb(17, 24, 39)");
    const themeColor = () => page.evaluate(() => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].find((meta) => matchMedia(meta.media).matches)?.content);
    expect(await themeColor()).toBe("#111827");
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await themeColor()).toBe("#f7f8fa");

    const manifest = await request.get("/manifest.webmanifest");
    expect(manifest.ok()).toBe(true);
    for (const icon of (await manifest.json()).icons) expect((await request.get(icon.src)).headers()["content-type"]).toBe(icon.type);
  });
});
