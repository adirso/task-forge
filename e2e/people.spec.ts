import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "a different long password";

async function signIn(page: Page, email = "demo@taskforge.local", password = "demo1234") {
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeAttached();
}
const linkOn = async (page: Page, heading: string) => {
  await expect(page.getByText(heading)).toBeVisible();
  return (await page.locator("code").textContent())!;
};
async function shot(page: Page, name: string) {
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/tas-147-${name}.png`, fullPage: true });
}

test("workspace browser smoke: invite, join a project, change and reset a password, deactivate", async ({ page, browser }) => {
  const email = `dana-${randomUUID().slice(0, 8)}@example.com`;
  await signIn(page);
  await page.goto("/?settings=people");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Create invite link" }).click();
  const invite = await linkOn(page, `Invite link for ${email}`);
  await shot(page, "desktop-invite");

  const context = await browser.newContext();
  const person = await context.newPage();
  await person.goto(invite);
  await expect(person.getByRole("heading", { name: "Join TaskForge" })).toBeVisible();
  await expect(person.getByText(email)).toBeVisible();
  await shot(person, "desktop-join");
  await person.getByLabel("Your name").fill("Dana Levi");
  await person.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await person.getByLabel("Repeat password").fill("something else entirely");
  await person.getByRole("button", { name: "Create account" }).click();
  await expect(person.getByRole("alert")).toContainText("do not match");
  await person.getByLabel("Repeat password").fill(PASSWORD);
  await person.getByRole("button", { name: "Create account" }).click();
  await expect(person.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  expect(person.url()).not.toContain("invite");

  // The administrator did not reload, and the new person is already offered.
  await page.getByRole("button", { name: "TaskForge. Drag to reorder" }).click();
  await page.getByRole("button", { name: "View project members" }).click();
  const picker = page.getByLabel("Add a person, agent, or integration");
  await expect(picker.locator("option", { hasText: "Dana Levi" }).first()).toBeAttached();
  const option = await picker.locator("option", { hasText: "Dana Levi" }).last().getAttribute("value");
  await picker.selectOption(option!);
  await page.getByRole("button", { name: "Add member" }).click();
  await expect(page.getByText("Member added")).toBeVisible();
  await person.reload();
  await expect(person.getByRole("button", { name: "TaskForge. Drag to reorder" })).toBeVisible();

  // Changing the password keeps this browser signed in.
  await person.goto("/?settings=account");
  await person.getByLabel("Current password").fill(PASSWORD);
  await person.getByLabel("New password").fill(NEW_PASSWORD);
  await shot(person, "desktop-password");
  await person.getByRole("button", { name: "Change password" }).click();
  await expect(person.getByText("Password changed")).toBeVisible();
  await person.reload();
  await expect(person.getByLabel("Current password")).toBeVisible();

  // A reset link opened in the same tab, without a reload, still shows the form.
  await page.goto("/?settings=people");
  const row = page.getByRole("listitem").filter({ hasText: email }).filter({ hasText: "Dana Levi" });
  await row.getByRole("button", { name: "Reset link" }).click();
  const reset = await linkOn(page, `Password reset link for ${email}`);
  await person.evaluate((hash) => { window.location.hash = hash; }, new URL(reset).hash);
  await expect(person.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
  await person.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await person.getByLabel("Repeat password").fill(PASSWORD);
  await person.getByRole("button", { name: "Save password" }).click();
  await expect(person.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  const again = await context.newPage();
  await again.goto(reset);
  await expect(again.getByRole("alert")).toContainText("already used");
  await again.close();

  // Deactivating sends an open browser back to the sign-in screen at its next request.
  page.on("dialog", (dialog) => void dialog.accept());
  await row.getByRole("button", { name: "Deactivate" }).click();
  await expect(row.getByText("Deactivated")).toBeVisible();
  await shot(page, "desktop-people");
  await person.getByRole("button", { name: "Needs you" }).first().click();
  await expect(person.getByRole("heading", { name: "Welcome back" })).toBeVisible();

  // Someone using a link in a browser where another person is signed in sees none of their data.
  await page.getByLabel("Email address").fill(`second-${email}`);
  await page.getByRole("button", { name: "Create invite link" }).click();
  const second = await linkOn(page, `Invite link for second-${email}`);
  await page.getByRole("button", { name: "TaskForge. Drag to reorder" }).click();
  await page.evaluate((hash) => { window.location.hash = hash; }, new URL(second).hash);
  await page.getByLabel("Your name").fill("Noa Bar");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Repeat password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("Noa Bar").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "TaskForge. Drag to reorder" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "View project members" })).toHaveCount(0);
  await context.close();
});

test("mobile workspace smoke: people settings and the invite page fit a phone screen", async ({ page, browser }) => {
  const email = `a-rather-long-address-${randomUUID().slice(0, 8)}@example.com`;
  await signIn(page);
  await page.goto("/?settings=people");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Create invite link" }).click();
  const invite = await linkOn(page, `Invite link for ${email}`);
  const overflow = (target: Page) => target.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await expect(page.getByRole("button", { name: `Revoke the link for ${email}` })).toBeVisible();
  await shot(page, "mobile-people");

  const context = await browser.newContext({ viewport: page.viewportSize()! });
  const person = await context.newPage();
  await person.goto(invite);
  await expect(person.getByRole("button", { name: "Create account" })).toBeInViewport({ ratio: 1 });
  expect(await overflow(person)).toBeLessThanOrEqual(0);
  await shot(person, "mobile-join");
  await page.getByRole("button", { name: `Revoke the link for ${email}` }).click();
  await expect(page.getByText("Link revoked")).toBeVisible();
  await person.reload();
  await expect(person.getByRole("heading", { name: "This link cannot be used" })).toBeVisible();
  await context.close();
});
