import { expect, test, type Page } from "@playwright/test";

/** Telegram itself is replaced here; delivery, retries and access are covered by the API tests. */
async function openAlerts(page: Page) {
  let channel: { channel: string; accountName: string; publicUrl: string } | null = null;
  let alerts = { channel: "TELEGRAM", available: false, accountName: null as string | null, connected: false, destinationLabel: null as string | null, enabled: false, lastError: null, readError: null };
  let linking = false;
  let checks = 0;
  const delivery = { channel: "TELEGRAM", userId: "u", userName: "Dana Levi", itemType: "AGENT_QUESTION", projectKey: "DEMO", taskNumber: 12, attemptCount: 1, nextAttemptAt: "", lastError: null, deliveredAt: null, createdAt: "2026-12-24T10:00:00.000Z", updatedAt: "" };
  await page.route("**/api/alerts**", async (route) => {
    const request = route.request();
    const action = `${request.method()} ${new URL(request.url()).pathname.replace("/api/alerts", "")}`;
    if (action === "PUT /channel") {
      channel = { channel: "TELEGRAM", accountName: "forge_bot", publicUrl: request.postDataJSON().publicUrl };
      alerts = { ...alerts, available: true, accountName: "forge_bot" };
    }
    if (action === "POST /link") linking = true;
    if (action === "POST /link") return route.fulfill({ json: { url: "https://t.me/forge_bot?start=code", expiresAt: new Date(Date.now() + 900_000).toISOString() } });
    // The API connects the person in the background; the page notices on its second check.
    if (action === "GET " && linking && (checks += 1) === 2) alerts = { ...alerts, connected: true, enabled: true, destinationLabel: "@dana" };
    if (action === "PATCH ") alerts = { ...alerts, enabled: request.postDataJSON().enabled };
    if (action === "POST /test") return route.fulfill({ json: { sent: true } });
    if (action.endsWith("/channel")) return route.fulfill({ json: { channel } });
    if (action.endsWith("/deliveries")) return route.fulfill({ json: { deliveries: [{ ...delivery, id: "1", status: "DELIVERED" }, { ...delivery, id: "2", status: "FAILED", itemType: "FAILED_RUN", attemptCount: 5, lastError: "Could not reach Telegram" }] } });
    return route.fulfill({ json: { alerts } });
  });
  await page.goto("/");
  await page.getByLabel("Email").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible();
  await page.goto("/?settings=alerts");
}

async function setUpAndConnect(page: Page) {
  await expect(page.getByText("Set up a Telegram bot below first.")).toBeVisible();
  await expect(page.getByText("This address opens only on this computer.")).toBeVisible();
  await page.getByLabel("Bot token").fill("123456789:AAexample_token_for_the_browser_test");
  await page.getByLabel("TaskForge address for links").fill("http://192.168.0.10:5173");
  await expect(page.getByText("This address opens only on this computer.")).toHaveCount(0);
  await page.getByRole("button", { name: "Save bot" }).click();
  await expect(page.getByText("TaskForge sends alerts as @forge_bot.")).toBeVisible();
  await expect(page.getByLabel("Bot token")).toHaveValue("");
  await page.getByRole("button", { name: "Connect Telegram" }).click();
  await expect(page.getByRole("link", { name: "Open @forge_bot" })).toHaveAttribute("href", "https://t.me/forge_bot?start=code");
  await expect(page.getByText("Waiting for you to press Start…")).toBeVisible();
  await expect(page.getByLabel(/Send me alerts/)).toBeChecked({ timeout: 10_000 });
  await expect(page.getByText("Waiting for you to press Start…")).toHaveCount(0);
}

test("workspace browser smoke: a person connects Telegram, sends a test, and turns alerts off", async ({ page }) => {
  await openAlerts(page);
  await setUpAndConnect(page);
  await page.getByRole("button", { name: "Send a test" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Test alert sent" })).toBeVisible();
  await expect(page.getByText("Failed after 5 attempts: Could not reach Telegram")).toBeVisible();
  await page.getByLabel(/Send me alerts/).click();
  await expect(page.getByLabel(/Send me alerts/)).not.toBeChecked();
});

test("mobile workspace smoke: alert settings fit a phone screen", async ({ page }) => {
  await openAlerts(page);
  await setUpAndConnect(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await expect(page.getByRole("button", { name: "Disconnect" })).toBeInViewport({ ratio: 1 });
});
