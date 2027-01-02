import { expect, test, type Locator, type Page } from "@playwright/test";

const phone = { width: 375, height: 812 };

async function signIn(page: Page) {
  await page.setViewportSize(phone);
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator(".dashboard-fab-area")).toBeVisible({ timeout: 15_000 });
}

const drawerOf = (page: Page) => page.getByRole("complementary", { name: "Mobile navigation" });

async function openDrawer(page: Page) {
  await page.getByRole("button", { name: "Open navigation menu" }).click();
  const drawer = drawerOf(page);
  await expect.poll(async () => (await drawer.boundingBox())?.x).toBe(0);
  return drawer;
}

/** True when nothing paints over the control's corners or centre. */
const unobstructed = (control: Locator) => control.evaluate((element) => {
  const box = element.getBoundingClientRect();
  const points = [[box.left + 8, box.top + 8], [box.right - 8, box.top + 8], [box.left + 8, box.bottom - 8], [box.right - 8, box.bottom - 8], [box.left + box.width / 2, box.top + box.height / 2]];
  return points.every(([x, y]) => element.contains(document.elementFromPoint(x!, y!)));
});

/** Fails unless one of `layers` takes the tap at the centre of every dashboard action. */
async function expectDashboardActionsBehind(page: Page, layers: string) {
  const actions = page.locator(".dashboard-fab-area button");
  await expect(actions).not.toHaveCount(0);
  for (const action of await actions.all()) {
    await expect.poll(() => action.evaluate((button, covering) => {
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return Boolean(hit?.closest(covering));
    }, layers), `${await action.innerText()} is behind ${layers}`).toBe(true);
  }
}

async function expectTouchTargets(buttons: Locator) {
  for (const button of await buttons.all()) {
    const box = (await button.boundingBox())!;
    expect(Math.min(box.width, box.height), await button.innerText()).toBeGreaterThanOrEqual(44);
  }
}

test.describe("mobile workspace smoke", () => {
  test("navigation drawer covers the page, closes, and is inert while closed", async ({ page }) => {
    await signIn(page);
    await expect(drawerOf(page)).toHaveCount(0);
    await expect(page.locator(".mobile-sidebar")).toHaveAttribute("inert", "");

    const drawer = await openDrawer(page);
    const close = drawer.getByRole("button", { name: "Close navigation menu" });
    await expect(close).toBeFocused();
    expect(await unobstructed(drawer)).toBe(true);
    await expectDashboardActionsBehind(page, ".mobile-sidebar, .mobile-nav-scrim");
    // A long project list scrolls inside the drawer.
    for (const button of await drawer.getByRole("button").all()) {
      await button.scrollIntoViewIfNeeded();
      expect(await unobstructed(button), (await button.getAttribute("aria-label")) ?? (await button.innerText())).toBe(true);
    }
    await expectTouchTargets(drawer.getByRole("button"));
    await expect(drawer.locator("kbd")).toBeHidden();

    const name = (await drawer.getByText("Alex Morgan").boundingBox())!;
    const email = (await drawer.getByText("demo@taskforge.local").boundingBox())!;
    expect(email.y).toBeGreaterThanOrEqual(name.y + name.height);

    await page.keyboard.press("Escape");
    await expect(drawerOf(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open navigation menu" })).toBeFocused();
    await openDrawer(page);
    await close.click();
    await expect(drawerOf(page)).toHaveCount(0);
  });

  test("dashboard buttons never cover dialogs, search, or notifications", async ({ page }) => {
    await signIn(page);
    await (await openDrawer(page)).getByRole("button", { name: "Create project" }).click();
    const create = page.getByRole("dialog");
    for (const name of ["Create project", "Cancel"]) expect(await unobstructed(create.getByRole("button", { name, exact: true }))).toBe(true);
    await create.getByRole("button", { name: "Cancel" }).click();

    await (await openDrawer(page)).getByRole("button", { name: "Log out" }).click();
    for (const name of ["Log out", "Cancel"]) expect(await unobstructed(page.getByRole("dialog").getByRole("button", { name, exact: true }))).toBe(true);
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

    await page.locator(".mobile-topbar").getByRole("button", { name: /^Notifications/ }).click();
    await expect.poll(() => unobstructed(page.locator(".notification-panel"))).toBe(true);
    await page.getByRole("complementary", { name: "Notifications" }).getByRole("button", { name: "Close notifications" }).click();
    await page.locator(".mobile-topbar").getByRole("button", { name: "Search" }).click();
    await expectDashboardActionsBehind(page, ".search-backdrop");
  });

  test("top bar badges, active inbox, and field sizes suit a phone", async ({ page }) => {
    await signIn(page);
    const topbar = page.locator(".mobile-topbar");
    await expectTouchTargets(topbar.getByRole("button"));
    const badge = topbar.getByRole("button", { name: "Notifications" }).locator("i");
    await expect(badge).toBeInViewport({ ratio: 1 });
    const bar = (await topbar.boundingBox())!;
    const box = (await badge.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(bar.y);
    expect(box.x + box.width).toBeLessThanOrEqual(phone.width);

    const inbox = topbar.getByRole("button", { name: /^Needs you/ });
    await expect(inbox).not.toHaveAttribute("aria-current", "page");
    await inbox.click();
    await expect(page).toHaveURL(/view=inbox/);
    await expect(inbox).toHaveAttribute("aria-current", "page");

    for (const url of ["/?project=TF&view=list", "/?project=TF&view=automations", "/?settings=account", "/#invite=expired-link"]) {
      if (url.includes("#")) await page.route("**/api/auth/links/check", (route) => route.fulfill({ json: { kind: "INVITE", email: "new.person@example.com" } }));
      await page.goto(url);
      const fields = page.locator("input:not([type=checkbox], [type=radio], [type=color], [hidden]), select, textarea");
      await expect(fields.first()).toBeAttached();
      expect(await fields.evaluateAll((items) => Math.min(...items.map((item) => parseFloat(getComputedStyle(item).fontSize)))), url).toBeGreaterThanOrEqual(16);
    }
  });
});
