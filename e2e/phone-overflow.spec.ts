import { expect, test, type Page } from "@playwright/test";
import { SETTINGS_TABS } from "../apps/web/src/lib/settingsNav";

// This spec keeps the viewport of its Playwright project, so it runs at both phone widths.
const pages = [
  { name: "home", url: "/", ready: ".widget-card" },
  { name: "board", url: "/?project=TF&view=board", ready: ".mobile-filter-toggle" },
  { name: "list", url: "/?project=TF&view=list", ready: ".mobile-filter-toggle" },
  { name: "phases", url: "/?project=TF&view=phases", ready: ".phase-list article" },
  { name: "automations", url: "/?project=TF&view=automations", ready: ".automation-rule-row" },
  { name: "project dashboard", url: "/?project=TF&view=dashboard", ready: ".project-dashboard .widget-card" },
  { name: "inbox", url: "/?view=inbox", ready: "main.workspace h1, main.workspace h2" },
  ...SETTINGS_TABS.map((tab) => ({ name: `settings ${tab}`, url: `/?settings=${tab}`, ready: "main.workspace h2" })),
];

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator(".dashboard-fab-area")).toBeVisible({ timeout: 15_000 });
}

/** Gives Home a long project name and an unbroken task title, which short seed data would never test. */
async function useLongNames(page: Page) {
  await page.route("**/api/dashboard/summary*", async (route) => {
    const response = await route.fetch();
    const summary = await response.json();
    Object.assign(summary.projects[0], { name: "Customer onboarding and billing migration workspace", trackedTimeSeconds: 1_234_567 });
    await route.fulfill({ response, json: summary });
  });
  await page.route("**/api/activity*", async (route) => {
    const response = await route.fetch();
    const feed = await response.json();
    const event = { id: "long-title", projectId: null, taskId: null, actorId: "someone", actorName: "Alex Morgan", actorKind: "HUMAN", actorAvatarUrl: null, action: "task.created", metadata: { title: "customer_onboarding_and_billing_migration_workspace_follow_up" }, createdAt: new Date().toISOString() };
    await route.fulfill({ response, json: { ...feed, activity: [event, ...feed.activity] } });
  });
}

/** These rows are meant to be swiped sideways. Anything else past the screen edge is a layout bug. */
const swipeable = [
  ".project-tabs", '[role="group"][aria-label="Show status"]', '[aria-label="Settings sections"]',
  '[role="listbox"][aria-label="Agents"]', '[role="tablist"]',
];

/** How far the document is wider than the screen, and what sticks out of it, even where a parent hides the overflow. */
const overflow = (page: Page) => page.evaluate((strips) => ({
  document: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
  past: [...document.querySelectorAll("main.workspace *")]
    .filter((element) => element.checkVisibility({ visibilityProperty: true }) && element.getBoundingClientRect().right > window.innerWidth + 1 && !element.closest(strips.join()))
    .map((element) => `${element.tagName.toLowerCase()}.${element.getAttribute("class")}`),
}), swipeable);

for (const mode of ["comfortable", "large"] as const) {
  test(`mobile workspace smoke: no page scrolls sideways with ${mode} text`, async ({ page }) => {
    test.setTimeout(60_000);
    await signIn(page);
    await page.goto("/?settings=appearance");
    await page.getByRole("button", { name: mode === "large" ? /Large Extra readable/ : /Comfortable Balanced/ }).click();
    await expect(page.locator("html")).toHaveAttribute("data-text-size", mode);
    await useLongNames(page);

    for (const { name, url, ready } of pages) {
      await page.goto(url);
      await expect(page.locator(ready).first(), name).toBeVisible();
      await page.waitForLoadState("networkidle");
      if (name === "home") for (const text of [/^Customer onboarding/, /customer_onboarding/]) await expect(page.locator(".widget-card").getByText(text).first()).toBeAttached();
      expect.soft(await overflow(page), `${name} at ${page.viewportSize()!.width}px`).toEqual({ document: 0, past: [] });
    }
  });
}
