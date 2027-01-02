import { expect, test, type Page } from "@playwright/test";

async function openBoard(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator("main.workspace")).toBeVisible({ timeout: 15_000 });
  await page.goto("/?project=TF&view=board");
  await expect(page.getByRole("region", { name: "To do tasks" })).toBeVisible();
}

const strip = (page: Page) => page.getByRole("group", { name: "Show status" });
const pill = (page: Page, name: RegExp) => strip(page).getByRole("button", { name });
const column = (page: Page, label: string) => page.getByRole("region", { name: `${label} tasks`, exact: true });
const card = (page: Page, key: string) => page.getByRole("button", { name: new RegExp(`^${key}:`) });

test.describe("mobile workspace smoke", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openBoard(page);
  });

  test("status pills jump straight to a board column", async ({ page }) => {
    await expect(pill(page, /^All/)).toHaveAttribute("aria-pressed", "true");
    const columns = page.getByRole("region", { name: / tasks$/ });
    const total = await columns.count();
    expect(total).toBeGreaterThan(2);
    await expect(strip(page).getByRole("button")).toHaveCount(total + 1);
    for (const button of await strip(page).getByRole("button").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // The strip stays under the top bar, so a jump works from the bottom of the board too.
    await columns.last().getByRole("button", { name: "Add task", exact: true }).scrollIntoViewIfNeeded();
    await page.locator(".workspace").evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await pill(page, /^In review/).tap();
    await expect(columns).toHaveCount(1);
    const header = column(page, "In review").locator("header");
    await expect(header).toBeInViewport({ ratio: 1 });
    const stripBox = (await strip(page).boundingBox())!;
    expect((await header.boundingBox())!.y).toBeGreaterThanOrEqual(stripBox.y + stripBox.height);
    await expect(pill(page, /^In review/)).toBeInViewport({ ratio: 1 });

    await pill(page, /^All/).tap();
    await expect(columns).toHaveCount(total);
    expect(await page.locator(".workspace").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

    // A wider window shows every column again, without the strip.
    await pill(page, /^To do/).tap();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(columns).toHaveCount(total);
    await expect(strip(page)).toBeHidden();
  });

  test("a card moves to another status by touch and rolls back on error", async ({ page }) => {
    const picker = page.getByLabel("Status of TF-3");
    const original = await picker.inputValue();
    expect((await picker.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/projects");
    await page.reload();
    const { projects } = await (await loaded).json();
    await expect(picker).toBeVisible();
    const available = projects.find((project: { key: string }) => project.key === "TF").availableStatuses;
    expect(await picker.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value))).toEqual(available);

    await page.route("**/api/tasks/*", (route) => route.request().method() === "PATCH" ? route.fulfill({ status: 500, json: { error: "Nope" } }) : route.fallback());
    await picker.selectOption("IN_PROGRESS");
    await expect(page.getByText("Could not move task")).toBeVisible();
    await expect(column(page, "To do").getByLabel("Status of TF-3")).toHaveValue(original);
    await page.unroute("**/api/tasks/*");

    // Hold the response to see the card move before the server answers.
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/tasks/*", async (route) => { if (route.request().method() === "PATCH") await held; await route.fallback(); });
    await pill(page, /^To do/).tap();
    const saved = page.waitForResponse((response) => response.request().method() === "PATCH" && /\/api\/tasks\/[^/]+$/.test(response.url()));
    await picker.selectOption("IN_PROGRESS");
    await expect(card(page, "TF-3")).toBeHidden();
    release();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({ status: "IN_PROGRESS" });
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.reload();
    await expect(column(page, "In progress").getByRole("button", { name: /^TF-3:/ })).toBeVisible();

    // Moving the last task away keeps its column open instead of jumping elsewhere.
    await pill(page, /^In review/).tap();
    const pickers = column(page, "In review").getByLabel(/^Status of/);
    const moved: string[] = [];
    while (await pickers.count()) {
      const label = (await pickers.first().getAttribute("aria-label"))!;
      moved.push(label);
      await pickers.first().selectOption("TODO");
      await expect(column(page, "In review").getByLabel(label)).toHaveCount(0);
    }
    await expect(pill(page, /^In review 0/)).toHaveAttribute("aria-pressed", "true");
    await expect(column(page, "In review")).toBeVisible();

    // Leave the shared fixture as it was.
    await pill(page, /^All/).tap();
    for (const label of moved) {
      await page.getByLabel(label).selectOption("IN_REVIEW");
      await expect(column(page, "In review").getByLabel(label)).toBeVisible();
    }
    const restored = page.waitForResponse((response) => response.request().method() === "PATCH" && response.request().postDataJSON().status === original);
    await page.getByLabel("Status of TF-3").selectOption(original);
    expect((await restored).status()).toBe(200);
  });

  test("column buttons are named and finger-sized", async ({ page }) => {
    for (const region of await page.getByRole("region", { name: / tasks$/ }).all()) {
      const label = (await region.getAttribute("aria-label"))!.replace(/ tasks$/, "");
      const create = (await region.getByRole("button", { name: `Create task in ${label}`, exact: true }).boundingBox())!;
      expect(Math.min(create.width, create.height), label).toBeGreaterThanOrEqual(44);
      expect((await region.getByRole("button", { name: "Add task", exact: true }).boundingBox())!.height, label).toBeGreaterThanOrEqual(44);
    }
    await page.getByRole("button", { name: "Create task in In progress" }).tap();
    await expect(page.getByRole("dialog").getByLabel("Task status")).toHaveValue("IN_PROGRESS");
  });
});

test.describe("workspace browser smoke", () => {
  test("the desktop board still moves tasks by dragging", async ({ page }) => {
    await openBoard(page);
    await expect(strip(page)).toBeHidden();
    await expect(page.getByLabel("Status of TF-3")).toBeHidden();
    for (const [from, to] of [["To do", "In progress"], ["In progress", "To do"]] as const) {
      const saved = page.waitForResponse((response) => response.request().method() === "PATCH");
      await column(page, from).getByRole("button", { name: /^TF-3:/ }).dragTo(column(page, to));
      expect((await saved).status()).toBe(200);
      await expect(column(page, to).getByRole("button", { name: /^TF-3:/ })).toBeVisible();
    }
  });
});
