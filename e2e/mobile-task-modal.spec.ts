import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

const phone = { width: 375, height: 812 };
const TITLE = "Add task filters for assignee, status and priority";
/** A 750x1624 image, the shape of a phone screenshot. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAu4AAAZYAQAAAADhunocAAACKElEQVR42u3MMQ0AAAwDoPqXUpVVsWQHCCA9Fb1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1+v1er1er9fr9Xq9Xq/X6/V6vV6v1//uBzFXFFXUn4bKAAAAAElFTkSuQmCC";

const sheetOf = (page: Page) => page.getByRole("dialog").filter({ has: page.getByRole("tablist", { name: "Task sections" }) });

async function signIn(page: Page) {
  await page.setViewportSize(phone);
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator(".dashboard-fab-area")).toBeVisible({ timeout: 15_000 });
}

/** Calls the API as the signed-in user. */
const call = (page: Page, method: string, path: string, body?: unknown) => page.evaluate(async ([verb, url, data]) => {
  const response = await fetch(`/api${url}`, { method: verb!, headers: { authorization: `Bearer ${localStorage.getItem("taskforge_token")}`, "content-type": "application/json" }, body: data });
  if (!response.ok) throw new Error(`${verb} ${url}: ${response.status} ${await response.text()}`);
  return response.json();
}, [method, path, body === undefined ? undefined : JSON.stringify(body)] as const);

async function createProject(page: Page) {
  const suffix = `${Date.now()}`.slice(-7);
  const { project } = await call(page, "POST", "/projects", { key: `M${suffix}`, name: `Mobile sheet ${suffix}` });
  return project as { id: string; key: string };
}

/** Opens a task that has a dependency, tags, a branch and two attachments. */
async function openDetailedTask(page: Page) {
  const project = await createProject(page);
  const { task: blocker } = await call(page, "POST", `/projects/${project.id}/tasks`, { title: "Agree on the filter names that every saved view, export and link will share" });
  const { task } = await call(page, "POST", `/projects/${project.id}/tasks`, { title: TITLE, tags: ["frontend", "mobile"], branch: "feature/task-filters", dependencyIds: [blocker.id] });
  for (const fileName of ["a-very-long-screenshot-name-from-a-phone-2026-12-26.png", "second.png"]) await call(page, "POST", `/tasks/${task.id}/attachments`, { fileName, mimeType: "image/png", data: `data:image/png;base64,${PNG}` });
  await page.goto(`/?project=${project.key}&view=list&task=${project.key}-${task.number}`);
  await expect(sheetOf(page)).toBeVisible();
  return { project, task };
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  await testInfo.attach(name, { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
}

/** Names the elements that stick out of the sheet sideways, or scroll sideways when they should not. */
const sideways = (sheet: Locator) => sheet.evaluate((root) => {
  const body = root.querySelector("[role=tablist]")!.nextElementSibling!;
  const wide = [...body.querySelectorAll("*")].filter((item) => !item.closest("option, svg") && item.getBoundingClientRect().right > window.innerWidth).map((item) => `${item.tagName}: ${item.textContent?.slice(0, 40)}`);
  return body.scrollWidth > body.clientWidth ? ["the sheet body", ...wide] : wide;
});

async function expectTouchTargets(buttons: Locator, minimum = 40) {
  expect(await buttons.count()).toBeGreaterThan(0);
  for (const button of await buttons.all()) {
    const box = (await button.boundingBox())!;
    expect(Math.min(box.width, box.height), (await button.getAttribute("aria-label")) ?? (await button.getAttribute("title")) ?? (await button.innerText())).toBeGreaterThanOrEqual(minimum);
  }
}

test.describe("mobile workspace smoke", () => {
  test("a task is created, read, and edited in a full-screen sheet", async ({ page }, testInfo) => {
    await signIn(page);
    const project = await createProject(page);
    await page.goto(`/?project=${project.key}&view=list`);
    await page.getByRole("button", { name: "Create task" }).first().click();
    const sheet = sheetOf(page);
    await expect(sheet.getByLabel("Task name")).toBeFocused();
    await sheet.getByLabel("Task name").fill(TITLE);
    await sheet.getByLabel("Task priority").selectOption("HIGH");
    await sheet.getByLabel("Description").fill("Created on a phone");
    await capture(page, testInfo, "create-task");
    await sheet.getByRole("button", { name: "Create task", exact: true }).click();
    await expect(sheet).toHaveCount(0);

    await page.getByRole("listitem").getByRole("button", { name: TITLE }).click();
    await expect.poll(() => sheet.boundingBox()).toEqual({ x: 0, y: 0, ...phone });
    await expect(sheet).toHaveCSS("border-radius", "0px");
    // Reading a task must not open the keyboard.
    await expect(sheet).toBeFocused();
    const title = sheet.getByRole("heading", { name: TITLE });
    expect(await title.evaluate((element) => element.scrollHeight <= element.clientHeight + 1 && element.scrollWidth <= element.clientWidth)).toBe(true);
    const titleBox = (await title.boundingBox())!;
    for (const name of ["Plan with agent", "Send to AI", "Copy link"]) expect((await sheet.getByRole("button", { name }).boundingBox())!.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
    for (const label of ["Task status", "Assignee", "Task priority"]) await expect(sheet.getByLabel(label, { exact: label !== "Assignee" }).first()).toBeInViewport({ ratio: 1 });
    await expectTouchTargets(sheet.locator("header button, footer button"));
    await capture(page, testInfo, "read-task");

    await sheet.getByLabel("Task status").selectOption("TODO");
    await sheet.getByRole("tab", { name: /^Updates/ }).click();
    await sheet.getByRole("textbox").fill("Checked from a phone");
    await sheet.getByRole("button", { name: /Post update/i }).click();
    await expect(sheet.getByText("Checked from a phone", { exact: true })).toBeVisible();
    await expect(sheet.getByRole("tab", { name: /^Plans/ })).toHaveCount(0);
    for (const name of [/^Agents/, /^Details/]) {
      const tab = sheet.getByRole("tab", { name });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expect(tab).toBeInViewport({ ratio: 1 });
      await expect(tab).toHaveCSS("border-bottom-color", "rgb(101, 84, 192)");
    }
    await expect(sheet.getByLabel("Task status")).toHaveValue("TODO");
    await sheet.getByLabel("Task name").fill(`${TITLE} now`);
    await sheet.getByRole("button", { name: "Save changes" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole("listitem").getByRole("button", { name: `${TITLE} now` })).toBeVisible();
  });

  test("task details, attachments, and previews fit a phone", async ({ page }, testInfo) => {
    await signIn(page);
    await openDetailedTask(page);
    const sheet = sheetOf(page);
    await expect(sheet.getByTitle("Download attachment")).toHaveCount(2);
    expect(await sideways(sheet)).toEqual([]);
    await expectTouchTargets(sheet.getByRole("button", { name: /^Remove / }));
    for (const title of ["Preview attachment", "Download attachment", "Remove attachment"]) await expectTouchTargets(sheet.getByTitle(title));
    // The control stays inside its pill even when the dependency title is cut off.
    const removeDependency = sheet.getByRole("button", { name: /^Remove dependency/ });
    expect(await removeDependency.evaluate((button) => button.getBoundingClientRect().right <= button.parentElement!.getBoundingClientRect().right)).toBe(true);

    const branch = sheet.getByLabel("Branch");
    await branch.scrollIntoViewIfNeeded();
    const icon = (await branch.locator("xpath=preceding-sibling::*").boundingBox())!;
    const field = (await branch.boundingBox())!;
    expect(Math.abs(icon.y + icon.height / 2 - field.y - field.height / 2)).toBeLessThanOrEqual(1);
    const textStart = field.x + await branch.evaluate((input) => parseFloat(getComputedStyle(input).paddingLeft));
    expect(textStart).toBeGreaterThanOrEqual(icon.x + icon.width + 4);
    await capture(page, testInfo, "branch");

    await sheet.getByTitle("Preview attachment").first().click();
    const preview = page.getByRole("dialog", { name: /^Preview of/ });
    await expectTouchTargets(preview.getByRole("button"));
    const stage = (await preview.locator("header + div").boundingBox())!;
    expect(stage.width).toBe(phone.width);
    const image = (await preview.getByAltText(/\.png$/).boundingBox())!;
    expect(image.y + image.height).toBeLessThanOrEqual((await preview.getByTitle("Next attachment").boundingBox())!.y);
    await capture(page, testInfo, "preview");
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);
    await expect(sheet).toBeVisible();
  });

  test("a chosen planner opens the Plans tab and reports a failure", async ({ page }) => {
    await signIn(page);
    const project = await createProject(page);
    const { task } = await call(page, "POST", `/projects/${project.id}/tasks`, { title: TITLE });
    const agentId = "00000000-0000-4000-8000-000000000111";
    await page.route(`**/api/projects/${project.id}`, async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.project.members.push(
        { id: agentId, name: "Planner", kind: "AGENT", webhookUrl: "https://runner.example/plan", webhookSecretConfigured: true },
        { id: "unconfigured", name: "No runner", kind: "AGENT" },
      );
      await route.fulfill({ response, json });
    });
    let started = false;
    const delivery = { id: "delivery", kind: "FIX", status: "PENDING", controlState: "ACTIVE", retryAt: new Date(Date.now() + 60000).toISOString() };
    const run = { id: "planning", kind: "PLAN", assignedAgentId: agentId, status: "PENDING", controlState: "ACTIVE", createdAt: new Date().toISOString() };
    await page.route(`**/api/tasks/${task.id}/runs`, async route => {
      if (route.request().method() === "POST") {
        expect(route.request().postDataJSON()).toEqual({ kind: "PLAN", agentId });
        started = true;
        return route.fulfill({ status: 201, json: { run } });
      }
      return route.fulfill({ json: { runs: started ? [{ ...run, status: "FAILED", lastError: "Runner unavailable" }, delivery] : [delivery], cycle: { count: 0, limit: 6 } } });
    });
    await page.goto(`/?project=${project.key}&task=${project.key}-${task.number}`);
    const sheet = sheetOf(page);
    await sheet.getByRole("button", { name: "Plan with agent" }).click();
    const picker = sheet.getByLabel("Planning agent");
    await expect(picker.locator("option")).toHaveText(["Choose an agent", "Planner"]);
    await picker.selectOption(agentId);
    await sheet.getByRole("button", { name: "Start planning" }).click();
    await expect(sheet.getByRole("tab", { name: /^Plans/ })).toHaveAttribute("aria-selected", "true");
    await expect(sheet.getByText("Planning with Planner…")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Retry now" })).toBeVisible();
    await expect(sheet.getByText(/Planning failed.*Runner unavailable/)).toBeVisible({ timeout: 10000 });
  });

  test("plans and agent runs stack on a phone", async ({ page }, testInfo) => {
    await signIn(page);
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const run = { taskId: "task", projectId: "project", requestedById: "agent", kind: "IMPLEMENTATION", controlState: "ACTIVE", controlVersion: 1, assignedAgentId: null, inputRequest: null, attemptCount: 1, maxAttempts: 3, leaseOwner: "smithy", leaseExpiresAt: at(120_000), heartbeatAt: at(-30_000), timeoutAt: at(300_000), lastError: null, createdAt: at(-60_000), updatedAt: at(-30_000), completedAt: null };
    const plan = { taskId: "task", sourceRunId: "00000000-0000-4000-8000-000000000201", version: 1, status: "PROPOSED", summary: "Split the filters into executable work", risks: [], acceptanceEvidence: ["Browser coverage"], requiresApproval: true, items: [{ key: "ui", title: "Build the filter sheet", description: "Render every filter in one column.", definitionOfDone: "Filters work with one thumb.", type: "FEATURE", priority: "MEDIUM", estimatePoints: 3, dependencyKeys: ["schema"] }], createdTaskIds: {}, proposedById: "agent", reviewedById: null, reviewComment: null, createdAt: at(0), reviewedAt: null };
    await page.route("**/api/tasks/*/runs", (route) => route.fulfill({ json: { runs: [{ ...run, id: "00000000-0000-4000-8000-000000000701", status: "RUNNING" }, { ...run, id: "00000000-0000-4000-8000-000000000702", kind: "RE_REVIEW", status: "RUNNING", controlState: "WAITING_FOR_INPUT", inputRequest: "Which region?" }], cycle: { count: 6, limit: 6, limitFailure: true } } }));
    await page.route("**/api/tasks/*/agent-logs*", (route) => route.fulfill({ json: { agentLogs: [{ id: "log", taskId: "task", runId: null, provider: "codex", stream: "system", category: "lifecycle", sequence: 1, eventId: "event:1:failure", content: "Task has reached the maximum autonomous delivery cycle limit", createdAt: at(0) }], page: { limit: 100, hasMore: false, nextCursor: null } } }));
    await page.route("**/api/tasks/*/artifacts*", (route) => route.fulfill({ json: { artifacts: [{ id: "artifact", runId: run.taskId, taskId: "task", projectId: "project", headSha: "abcdef1234567890abcdef1234567890abcdef12", type: "TEST_RESULT", name: "API integration tests", mediaType: "application/json", size: 128, contentHash: "1234567890abcdef".repeat(4), metadata: { command: "npm test", status: "PASS" }, createdById: "agent", createdAt: at(0), downloadUrl: "/api/artifacts/artifact/content" }] } }));
    await page.route("**/api/tasks/*/plans**", (route) => route.fulfill({ json: { plans: [{ ...plan, id: "plan-1" }, { ...plan, id: "plan-2", version: 2, status: "APPROVED", createdTaskIds: { ui: "00000000-0000-4000-8000-000000000901" } }] } }));
    await openDetailedTask(page);
    const sheet = sheetOf(page);

    await sheet.getByRole("tab", { name: /^Plans/ }).click();
    await expect(sheet.getByText("1 executable task created")).toBeVisible();
    expect(await sideways(sheet)).toEqual([]);
    const boxOf = async (text: string) => (await sheet.getByText(text).first().boundingBox())!;
    const [heading, subtitle] = [await boxOf("Implementation plans"), await boxOf("Immutable proposals")];
    expect(subtitle.y).toBeGreaterThanOrEqual(heading.y + heading.height);
    const [description, done] = [await boxOf("Render every filter"), await boxOf("Filters work with one thumb")];
    expect(done.y).toBeGreaterThan(description.y + description.height);
    await expectTouchTargets(sheet.locator(".plan-item").getByRole("button"));
    await capture(page, testInfo, "plans");

    await sheet.getByRole("tab", { name: /^Agents/ }).click();
    await expect(sheet.getByText("Autonomous cycle limit reached")).toBeVisible();
    expect(await sideways(sheet)).toEqual([]);
    const panel = sheet.getByRole("tablist").locator("xpath=following-sibling::*[1]");
    await expectTouchTargets(panel.getByRole("button"));
    await expectTouchTargets(panel.locator("select"));
    for (const control of await panel.getByRole("button").all()) expect(await control.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(12);
    const picker = (await panel.getByLabel("Reassign IMPLEMENTATION run").boundingBox())!;
    const apply = (await panel.getByRole("button", { name: "Apply" }).first().boundingBox())!;
    expect(apply.x).toBeGreaterThanOrEqual(picker.x + picker.width);
    expect(Math.abs(apply.y - picker.y)).toBeLessThanOrEqual(1);
    await capture(page, testInfo, "agents");
  });

  test("Escape closes only the topmost surface", async ({ page }) => {
    await signIn(page);
    await openDetailedTask(page);
    const sheet = sheetOf(page);

    await sheet.getByRole("button", { name: "Send to AI" }).click();
    const handoff = page.getByRole("dialog", { name: /with AI$/ });
    await expect(handoff).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(handoff).toHaveCount(0);
    await expect(sheet).toBeVisible();

    await sheet.getByRole("button", { name: /Select a task dependency/ }).click();
    await page.keyboard.press("Escape");
    await expect(sheet.getByLabel("Search dependencies")).toHaveCount(0);
    await expect(sheet).toBeVisible();

    const search = page.getByRole("dialog", { name: "Search all tasks" });
    for (const focused of [true, false]) {
      await page.keyboard.press("Control+k");
      await expect(search).toBeVisible();
      if (!focused) await search.getByRole("textbox").blur();
      await page.keyboard.press("Escape");
      await expect(search).toHaveCount(0);
      await expect(sheet).toBeVisible();
    }

    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // Escape on a new task also steps back over its history entry, as Close does.
    await page.getByRole("button", { name: "Create task" }).first().click();
    await expect(sheet).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean(window.history.state?.newTask))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => Boolean(window.history.state?.newTask))).toBe(false);
  });

  test("the sheet footer stays above the keyboard and fits larger text", async ({ page }) => {
    await signIn(page);
    await page.evaluate(() => localStorage.setItem("taskforge_text_size", "large"));
    await openDetailedTask(page);
    const sheet = sheetOf(page);
    const save = sheet.getByRole("button", { name: "Save changes" });
    await expect(save).toBeInViewport({ ratio: 1 });

    // Headless Chromium has no keyboard, so report the visible area a phone would.
    const visibleHeight = 460;
    await sheet.getByLabel("Description").focus();
    await page.evaluate((height) => {
      Object.defineProperty(window.visualViewport!, "height", { configurable: true, get: () => height });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    }, visibleHeight);
    await expect.poll(async () => { const box = (await save.boundingBox())!; return box.y + box.height; }).toBeLessThanOrEqual(visibleHeight);
    expect((await sheet.boundingBox())!.y).toBe(0);
    await expect(sheet.getByRole("button", { name: "Close", exact: true })).toBeInViewport({ ratio: 1 });
  });
});
