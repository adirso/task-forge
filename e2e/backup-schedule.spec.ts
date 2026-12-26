import { expect, test, type Page } from "@playwright/test";

/** Making backups is covered by the API tests; this checks what administrators see. */
async function openBackups(page: Page, schedule: Record<string, unknown>) {
  const base = { enabled: true, folder: "/mnt/backup-disk/taskforge", keep: 7, includeSecrets: false, running: false, lastSuccessAt: null, lastFileName: null, lastFileSize: null, lastError: null, lastFailedAt: null, failing: false, nextRunAt: null };
  await page.route("**/api/backup/schedule", (route) => route.fulfill({ json: { schedule: { ...base, ...schedule } } }));
  await page.goto("/");
  await page.getByLabel("Email").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible();
  await page.goto("/?settings=backup");
}

const failed = { lastSuccessAt: "2026-12-25T10:00:00.000Z", lastFileName: "taskforge-scheduled-20261225T100000Z-0123abcd.tar.gz", lastFileSize: 20480, lastError: "There is not enough disk space for the backup", lastFailedAt: "2026-12-26T10:00:00.000Z", failing: true };

test("workspace browser smoke: settings show the last backup and why the latest one failed", async ({ page }) => {
  await openBackups(page, failed);
  const card = page.getByRole("region", { name: /Daily backup/ });
  await expect(card.getByText(failed.lastFileName)).toBeVisible();
  await expect(card.getByRole("status")).toContainText("The last backup failed. There is not enough disk space for the backup");
});

test("workspace browser smoke: settings explain how to turn daily backups on", async ({ page }) => {
  await openBackups(page, { enabled: false, folder: null });
  await expect(page.getByText("Set a backup folder on the server to turn it on.")).toBeVisible();
});

test("mobile workspace smoke: the backup schedule fits a phone screen", async ({ page }) => {
  await openBackups(page, failed);
  await expect(page.getByRole("region", { name: /Daily backup/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});
