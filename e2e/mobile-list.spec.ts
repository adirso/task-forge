import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const longTitle = "Replace the horizontally scrolling task table with cards that wrap every word of a long title";
const prUrl = "https://github.com/example/task-forge/pull/175";
const sizes = [{ width: 320, height: 568 }, { width: 375, height: 812 }, { width: 430, height: 932 }];

async function openList(page: Page, request: APIRequestContext) {
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator(".dashboard-fab-area")).toBeVisible({ timeout: 15_000 });
  const token = await page.evaluate(() => localStorage.getItem("taskforge_token"));
  const call = async (method: string, url: string, data?: unknown) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${token}` } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const suffix = String(Date.now() % 1000000);
  const key = `ML${suffix}`;
  const { project } = await call("POST", "/projects", { key, name: `Mobile list ${suffix}`, description: "", color: "#6554C0" });
  const { user } = await call("GET", "/auth/me");
  const addTask = async (input: object) => (await call("POST", `/projects/${project.id}/tasks`, { status: "TODO", ...input })).task as { id: string; number: number };
  const blocker = await addTask({ title: "Blocking work" });
  const task = await addTask({
    title: longTitle, type: "SECURITY", priority: "URGENT", assigneeId: user.id, estimatePoints: 5, dueDate: "2030-03-14",
    tags: ["mobile", "accessibility", "responsive-layout"], dependencyIds: [blocker.id],
    branch: "agent/mobile-list", pullRequestUrl: prUrl, pullRequestTitle: "Mobile list", pullRequestState: "OPEN",
  });
  await addTask({ title: `Subtask with an unbroken word ${"x".repeat(80)}`, parentId: task.id });
  await call("POST", `/projects/${project.id}/phases`, { number: 9, goal: "Nothing planned yet", isActive: false });
  await page.goto(`/?project=${key}&view=list`);
  return { key, task, blocker, userName: user.name as string, finish: () => call("POST", `/projects/${project.id}/archive`) };
}

test.describe("mobile workspace smoke", () => {
  test("the task list shows full cards without sideways scrolling", async ({ page, request }, testInfo) => {
    const f = await openList(page, request);
    const card = page.getByRole("listitem").filter({ hasText: longTitle });
    for (const size of sizes) {
      await page.setViewportSize(size);
      await expect(card).toBeVisible();
      await expect(page.getByRole("table")).toHaveCount(0);
      for (const text of [`${f.key}-${f.task.number}`, "To do", "Urgent", "Security", f.userName, "5 pts", "Mar 14", `${f.key}-${f.blocker.number}`, `Waiting for dependencies: ${f.key}-${f.blocker.number}`, "mobile"]) {
        await expect(card.getByText(text).first(), text).toBeVisible();
      }
      await expect(page.getByRole("listitem").filter({ hasText: "Subtask with" }).getByText("Subtask", { exact: true })).toBeVisible();
      await expect(page.getByText("No tasks match this phase and the current filters.")).toBeVisible();
      // Includes clipped content: the phase sections hide their overflow, so the page width alone proves nothing.
      const wide = await page.locator(".content-area").evaluate((area) => [area, ...area.querySelectorAll("section, ul, li, li > *")]
        .filter((element) => element.scrollWidth > element.clientWidth && getComputedStyle(element).display !== "inline")
        .map((element) => `${element.tagName}.${element.className}`));
      expect(wide, `${size.width}px`).toEqual([]);
      expect(await page.locator(".workspace").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      const link = (await card.getByRole("link").boundingBox())!;
      expect(link.height).toBeGreaterThanOrEqual(44);
      expect(link.x + link.width).toBeLessThanOrEqual(size.width);
      await testInfo.attach(`list-${size.width}`, { body: await page.screenshot(), contentType: "image/png" });
    }
    // Wider screens keep the table.
    await page.setViewportSize({ width: 651, height: 900 });
    await expect(page.getByRole("columnheader")).toHaveCount(20);
    await expect(card).toHaveCount(0);
    await f.finish();
  });

  test("a list card opens its task, its pull request link does not, and phases stay collapsed", async ({ page, request, context }) => {
    const f = await openList(page, request);
    await context.route("https://github.com/**", (route) => route.fulfill({ body: "Pull request" }));
    const card = page.getByRole("listitem").filter({ hasText: longTitle });
    const dialog = page.getByRole("dialog");

    const popup = page.waitForEvent("popup");
    await card.getByRole("link", { name: /PR open/ }).tap();
    const pullRequest = await popup;
    await expect(pullRequest).toHaveURL(prUrl);
    await pullRequest.close();
    await expect(dialog).toHaveCount(0);

    // Tapping anywhere on the card works, not only the title.
    await card.tap({ position: { x: 5, y: 5 } });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: longTitle })).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);

    await card.getByRole("button", { name: `${f.key}-${f.task.number}: ${longTitle}` }).focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();

    const phase = page.getByRole("button", { name: /Nothing planned yet/ });
    await phase.click();
    await expect(phase).toHaveAttribute("aria-expanded", "false");
    await page.reload();
    await expect(phase).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText("No tasks match this phase and the current filters.")).toHaveCount(0);
    await expect(card).toBeVisible();
    await f.finish();
  });
});
