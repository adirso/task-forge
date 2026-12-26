import { expect, test, type Locator, type Page } from "@playwright/test";

const sizes = [{ width: 375, height: 812 }, { width: 320, height: 568 }, { width: 430, height: 932 }];

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator(".dashboard-fab-area")).toBeVisible({ timeout: 15_000 });
}

async function openView(page: Page, view: string) {
  await page.goto(`/?project=TF&view=${view}`);
  await expect(page.locator(".project-tabs .active")).toHaveText(new RegExp(view, "i"));
}

const boxOf = async (locator: Locator) => (await locator.boundingBox())!;
const scrollTop = (page: Page) => page.locator(".workspace").evaluate((element) => element.scrollTop);

async function wheel(page: Page, distance: number) {
  const { width, height } = page.viewportSize()!;
  await page.mouse.move(width / 2, height - 40);
  await page.mouse.wheel(0, distance);
}

test.describe("mobile workspace smoke", () => {
  for (const size of sizes) {
    test(`project header, tabs, and filters fit a ${size.width}px phone`, async ({ page }) => {
      await page.setViewportSize(size);
      await signIn(page);
      await openView(page, "board");

      const header = page.locator(".project-header");
      await expect(header.getByRole("button", { name: /^(Search|Notifications|Settings)/ })).toHaveCount(0);
      for (const name of ["Search", "Notifications"]) await expect(page.locator(".mobile-topbar").getByRole("button", { name })).toBeVisible();

      // One row, left to right, with nothing overlapping or leaving the screen. Avatars can spill out of their own button.
      const actions = [...await header.locator(".avatar-stack > *").all(), header.getByRole("button", { name: "Create task" }), header.getByRole("button", { name: "Project actions" })];
      let edge = 0;
      for (const [index, action] of actions.entries()) {
        const box = await boxOf(action);
        // Avatars deliberately overlap each other by 5px.
        expect(box.x).toBeGreaterThanOrEqual(index > 0 && index < actions.length - 2 ? edge - 5 : edge);
        edge = box.x + box.width;
      }
      expect(edge).toBeLessThanOrEqual(size.width);

      await page.locator(".mobile-filter-toggle").click();
      for (const name of ["Status", "Assignee", "Priority", "Tags"]) {
        await page.locator(".toolbar-filters").getByRole("button", { name, exact: true }).click();
        const menu = page.getByRole("listbox", { name });
        await expect(menu).toBeInViewport({ ratio: 1 });
        const box = await boxOf(menu);
        expect(box.x, name).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, name).toBeLessThanOrEqual(size.width);
        for (const option of await menu.getByRole("option").all()) expect((await boxOf(option)).height).toBeGreaterThanOrEqual(44);
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
      }

      for (const view of ["automations", "phases", "list", "board", "dashboard"]) {
        await openView(page, view);
        await expect(page.locator(".project-tabs .active"), view).toBeInViewport({ ratio: 1 });
        // Only the tab strip and wide page content may scroll sideways, never the page itself.
        expect(await page.locator(".workspace").evaluate((element) => element.scrollWidth <= element.clientWidth), view).toBe(true);
      }
      await page.locator(".project-tabs").getByRole("button", { name: "Automations" }).click();
      await expect(page.locator(".project-tabs .active")).toHaveText(/Automations/);
      await expect(page.locator(".project-tabs .active")).toBeInViewport({ ratio: 1 });
    });
  }

  test("project pages scroll the header and filters away", async ({ page }) => {
    await page.setViewportSize(sizes[0]!);
    await signIn(page);
    for (const view of ["board", "list", "phases", "automations", "dashboard"]) {
      await openView(page, view);
      await expect.poll(async () => { await wheel(page, 600); return scrollTop(page); }, { message: view }).toBeGreaterThan(300);
      await expect(page.locator(".project-header")).not.toBeInViewport();
      if (view === "board" || view === "list") await expect(page.locator(".content-toolbar")).not.toBeInViewport();
      expect((await boxOf(page.locator(".mobile-topbar"))).y).toBe(0);
    }
    // The task list belongs to the List tab only.
    await expect(page.locator(".content-area")).toBeHidden();

    // A new page starts at its top.
    await page.locator(".mobile-topbar").getByRole("button", { name: /^Needs you/ }).click();
    await expect(page).toHaveURL(/view=inbox/);
    await expect.poll(() => scrollTop(page)).toBe(0);
  });

  test("the phase banner stays compact and keeps its controls", async ({ page }) => {
    await page.setViewportSize(sizes[0]!);
    await signIn(page);
    await openView(page, "board");
    const picker = page.getByLabel("Board phase");
    const manage = page.getByRole("button", { name: "Manage phases" });
    const banner = await boxOf(page.locator(".content-area div").filter({ has: picker }).filter({ has: manage }).last());
    expect(banner.height).toBeLessThanOrEqual(110);
    for (const control of [picker.locator(".."), manage]) expect((await boxOf(control)).height).toBeGreaterThanOrEqual(44);

    await picker.selectOption({ label: "Phase 1" });
    await expect(page).toHaveURL(/phase=1/);
    await expect(page.getByText("Viewing phase")).toBeVisible();
    await manage.click();
    await expect(page.getByRole("heading", { name: "Project phases" })).toBeVisible();
  });
});
