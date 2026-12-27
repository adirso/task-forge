import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  use: {
    baseURL: "http://127.0.0.1:5174",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    testIdAttribute: "data-testid",
  },
  webServer: {
    command: "node e2e/serve.mjs",
    url: "http://127.0.0.1:5174",
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: "desktop", grep: /workspace browser smoke/, use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", grep: /mobile workspace smoke/, use: { ...devices["Pixel 7"] } },
    {
      // iPhone-sized: headers, filters, and secondary pages overflow here before they do at Pixel 7 width.
      name: "mobile-narrow",
      grep: /mobile workspace smoke/,
      // These specs set 375x812 themselves, so the "mobile" project already runs them at this width.
      testIgnore: /(mobile-[\w-]+|large-text)\.spec\.ts$/,
      use: { ...devices["Pixel 7"], viewport: { width: 375, height: 812 }, screen: { width: 375, height: 812 } },
    },
  ],
});
