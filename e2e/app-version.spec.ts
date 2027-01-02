import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

test.describe("workspace browser smoke", () => {
  test("shows the running version under the logo at every sidebar width", async ({ page }, testInfo) => {
    await page.goto("/");
    await page.getByLabel("Email address").fill("demo@taskforge.local");
    await page.getByLabel("Password").fill("demo1234");
    await page.getByRole("button", { name: /continue/i }).click();
    await expect(page.locator("main.workspace")).toBeVisible({ timeout: 15_000 });

    for (const { name, width } of [{ name: "desktop", width: 1280 }, { name: "rail", width: 800 }, { name: "mobile", width: 375 }]) {
      await page.setViewportSize({ width, height: 812 });
      if (name === "mobile") await page.getByRole("button", { name: "Open navigation menu" }).click();
      const sidebar = page.locator(name === "mobile" ? ".mobile-sidebar" : ".sidebar:not(.mobile-sidebar)");
      await expect.poll(async () => (await sidebar.boundingBox())?.x).toBe(0);
      const label = sidebar.getByTestId("app-version");
      await expect(label).toBeVisible();
      await expect(label).toHaveText(`v${version}`);
      const [box, bar, mark] = [await label.boundingBox(), await sidebar.boundingBox(), await sidebar.locator(".brand-mark").boundingBox()];
      expect(box!.x + box!.width).toBeLessThanOrEqual(bar!.x + bar!.width);
      if (name === "rail") expect(box!.y).toBeGreaterThanOrEqual(mark!.y + mark!.height);
      await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
    }
  });
});
