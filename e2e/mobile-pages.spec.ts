import { expect, test, type Locator, type Page } from "@playwright/test";

const phones = [{ width: 375, height: 812 }, { width: 320, height: 568 }];

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator(".dashboard-fab-area")).toBeVisible({ timeout: 15_000 });
}

/** Fails when the page, or any of the given containers, has content wider than itself. */
async function expectNoOverflow(page: Page, ...containers: string[]) {
  for (const selector of ["html", ...containers]) {
    const widest = await page.locator(selector).evaluateAll((items) => Math.max(...items.map((item) => item.scrollWidth - item.clientWidth)));
    expect(widest, `${selector} at ${page.viewportSize()!.width}px`).toBeLessThanOrEqual(0);
  }
}

const columns = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
const boxOf = async (locator: Locator) => (await locator.boundingBox())!;

async function expectTouchTargets(controls: Locator) {
  expect(await controls.count()).toBeGreaterThan(0);
  for (const control of await controls.all()) {
    const box = await boxOf(control);
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
}

test.describe("mobile workspace smoke", () => {
  for (const phone of phones) {
    const size = `${phone.width}x${phone.height}`;

    test(`phases stack at ${size}`, async ({ page }) => {
      await page.setViewportSize(phone);
      await signIn(page);
      await page.goto("/?project=TF&view=phases");
      const cards = page.locator(".phase-list article");
      await expect(cards.first()).toBeVisible();
      await expectNoOverflow(page, ".content-area", ".phases-page", ".phase-stats", ".phase-list article");
      expect(await columns(page.locator(".phase-stats"))).toBe(2);
      expect(await columns(page.locator(".phases-page-layout"))).toBe(1);
      expect(await columns(page.locator(".new-phase-fields"))).toBe(1);

      const idle = cards.filter({ has: page.getByRole("button", { name: "Set active" }) }).first();
      const text = await boxOf(idle.locator("p"));
      expect((await boxOf(idle.getByRole("button", { name: "Set active" }))).y).toBeGreaterThanOrEqual(text.y + text.height);
      expect(text.width).toBeGreaterThan(phone.width / 2);
      await expectTouchTargets(page.locator(".phase-delete"));
    });

    test(`automation rules stack at ${size}`, async ({ page }) => {
      await page.setViewportSize(phone);
      await signIn(page);
      await page.goto("/?project=TF&view=automations");
      const operator = page.getByLabel("Condition operator");
      await operator.selectOption("changed_from_to");
      const rule = page.locator(".automation-rule-row.is-transition");
      const inner = await rule.evaluate((element) => element.clientWidth - parseFloat(getComputedStyle(element).paddingLeft) - parseFloat(getComputedStyle(element).paddingRight));
      const values = rule.locator(".automation-transition-values select");
      await expect(values).toHaveCount(2);
      for (const field of [operator, values.first(), values.last()]) {
        expect((await boxOf(field)).width).toBeCloseTo(inner, 0);
      }
      await expectNoOverflow(page, ".automation-page", ".automation-builder", ".automation-rule-row", ".automation-builder-footer");
      await expectTouchTargets(page.locator(".automation-remove"));
    });

    test(`agent ops fits at ${size}`, async ({ page }) => {
      await page.setViewportSize(phone);
      await signIn(page);
      await page.goto("/?settings=agentops");
      await expect(page.locator(".agent-ops-card").first()).toBeVisible();
      await expectNoOverflow(page, ".agent-ops", ".agent-ops-grid", ".agent-ops-card");
      const refresh = await boxOf(page.locator(".agent-ops-refresh"));
      expect(refresh.x + refresh.width).toBeLessThanOrEqual(phone.width);
    });

    test(`dashboard controls stay clear of widgets at ${size}`, async ({ page }) => {
      await page.setViewportSize(phone);
      await signIn(page);
      for (const url of ["/", "/?project=TF&view=dashboard"]) {
        const project = url !== "/";
        await page.goto(url);
        const cards = page.locator(".widget-card");
        await expect(cards.first()).toBeVisible();
        const save = page.getByRole("button", { name: "Save budget" });
        if (project) await page.getByRole("button", { name: "Add budget" }).click();
        await expectNoOverflow(page, ".dashboard-page", ".dashboard-mobile-list", ...(project ? [".project-dashboard"] : []));

        // The controls are part of the page, above the first widget.
        const controls = page.locator(".dashboard-fab-area");
        await expect(controls).toHaveCSS("position", "static");
        const bar = await boxOf(controls);
        expect(bar.y + bar.height).toBeLessThanOrEqual((await boxOf(cards.first())).y);
        await expectTouchTargets(controls.getByRole("button"));
        await expectTouchTargets(cards.first().getByRole("button", { name: /^(Close|Refresh) / }));
        await expect(cards.first().locator(".widget-drag-handle")).toHaveCSS("cursor", "default");

        if (project) {
          // Only the project dashboard scrolls, not the widget area inside it.
          await expect(page.locator(".dashboard-page")).toHaveCSS("overflow-y", "visible");
          await expect(page.locator(".content-area")).toBeHidden();
          await save.click({ trial: true });
          await cards.last().getByRole("button", { name: /^Close / }).click({ trial: true });
        }

        const add = controls.getByRole("button", { name: "Add widget" });
        await add.click();
        const sheet = page.getByRole("dialog", { name: "Add widget" });
        const box = await boxOf(page.locator(".widget-picker"));
        expect(box.y).toBeGreaterThan(0);
        expect(Math.round(box.width)).toBe(phone.width);
        expect(Math.round(box.y + box.height)).toBe(phone.height);
        // The scrim covers the header above the sheet, and tapping it closes the sheet.
        await page.mouse.click(phone.width / 2, 8);
        await expect(sheet).toHaveCount(0);
        await expect(add).toBeFocused();
        await add.click();
        await page.keyboard.press("Escape");
        await expect(sheet).toHaveCount(0);
        await expect(add).toBeFocused();

        // Focus stays in the sheet in both directions, so no key reaches the widgets behind it.
        const count = await cards.count();
        const items = sheet.locator(".widget-picker-item");
        const close = sheet.getByRole("button", { name: "Close widget picker" });
        await add.click();
        await expect(close).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(items.last()).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(close).toBeFocused();
        for (const key of ["Tab", "Shift+Tab"]) {
          for (let press = (await items.count()) + 2; press > 0; press--) {
            await page.keyboard.press(key);
            await expect(sheet.locator(":focus")).toHaveCount(1);
          }
        }
        // The page behind is inert, so its controls cannot take focus at all.
        await page.getByRole("button", { name: /^Close .* widget$/, includeHidden: true }).last().evaluate((button) => button.focus());
        await expect(sheet.locator(":focus")).toHaveCount(1);
        await page.keyboard.press("Escape");
        await expect(sheet).toHaveCount(0);
        await expect(add).toBeFocused();
        await expect(cards).toHaveCount(count);

        await add.click();
        await items.last().click();
        await expect(cards).toHaveCount(count + 1);
      }
    });
  }
});

test("workspace browser smoke: phases and automations keep two columns", async ({ page }) => {
  await signIn(page);
  for (const width of [1280, 920]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/?project=TF&view=phases");
    await expect(page.locator(".phase-list article").first()).toBeVisible();
    expect(await columns(page.locator(".phases-page-layout"))).toBe(2);
    await expectNoOverflow(page, ".content-area", ".phase-list article");
    // The labels keep a gap on both sides, so neighbours never read as one word.
    const gaps = await page.locator(".phase-stats > span").evaluateAll((stats) => stats.map((stat) => {
      const text = document.createRange();
      text.selectNodeContents(stat);
      const inner = text.getBoundingClientRect(), outer = stat.getBoundingClientRect();
      return Math.min(inner.left - outer.left, outer.right - inner.right);
    }));
    expect(Math.min(...gaps), `phase stat label gap at ${width}px`).toBeGreaterThanOrEqual(8);
    await page.goto("/?project=TF&view=automations");
    await page.getByLabel("Condition operator").selectOption("changed_from_to");
    expect(await columns(page.locator(".automation-layout"))).toBe(2);
    await expectNoOverflow(page, ".automation-page", ".automation-rule-row");
  }
});
