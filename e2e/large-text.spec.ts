import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";

const phone = { width: 375, height: 812 };

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator(".dashboard-fab-area")).toBeVisible({ timeout: 15_000 });
  return (await page.evaluate(() => localStorage.getItem("taskforge_token")))!;
}

/** A project that puts text in every panel this check covers. */
async function seed(request: APIRequestContext, token: string) {
  const suffix = String(Date.now() % 1000000);
  const key = `LT${suffix}`;
  const call = async (auth: string, method: string, url: string, data?: unknown) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${auth}` } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const { project } = await call(token, "POST", "/projects", { key, name: `Large text QA ${suffix}`, description: "", color: "#6554C0" });
  const { user: agent } = await call(token, "POST", "/users/agents", { name: `Reader agent ${suffix}` });
  await call(token, "POST", `/projects/${project.id}/members`, { userId: agent.id, role: "MEMBER" });
  await call(token, "PATCH", `/users/${agent.id}/webhook`, { webhookUrl: "https://agent.example/agents/codex" });
  const agentToken = (await call(token, "POST", `/users/${agent.id}/tokens`, { name: "Phone token" })).token;
  const { user: integration } = await call(token, "POST", "/users/integrations", { name: `Reader integration ${suffix}` });
  const { phase } = await call(token, "POST", `/projects/${project.id}/phases`, { number: 2, goal: "Keep every label readable on a phone without pinch-zooming", isActive: true });
  await call(token, "POST", `/projects/${project.id}/phases`, { number: 3, goal: "Follow up on desktop", isActive: false });
  const blocker = (await call(token, "POST", `/projects/${project.id}/tasks`, { title: "Blocking task", status: "TODO", phaseId: phase.id })).task;
  const { task } = await call(token, "POST", `/projects/${project.id}/tasks`, {
    title: "Readable phone labels", status: "TODO", phaseId: phase.id, assigneeId: agent.id, estimatePoints: 3,
    tags: ["mobile", "accessibility", "typography", "regression"], dependencyIds: [blocker.id], blockedReason: "Waiting for the design review",
  });
  await call(token, "POST", `/tasks/${task.id}/updates`, { body: "Raised the smallest labels." });
  const created = (await call(token, "POST", `/tasks/${task.id}/runs`, { kind: "REVIEW" })).run;
  const { run } = await call(agentToken, "POST", `/runs/${created.id}/claim`, { leaseMs: 600_000 });
  await call(agentToken, "POST", `/tasks/${task.id}/agent-logs`, { runId: run.id, provider: "codex", stream: "stdout", sequence: 1, content: "Checking label sizes at 375 pixels wide." });
  return { key, task, agent, integration, finish: () => call(token, "POST", `/projects/${project.id}/archive`) };
}

/** Text on screen that is smaller than the minimum, as "size: text". */
const smallText = (page: Page, minimum: number) => page.evaluate((min) => {
  const found = new Set<string>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent!.trim();
    const element = walker.currentNode.parentElement!;
    if (!text || !element.checkVisibility({ visibilityProperty: true })) continue;
    const size = parseFloat(getComputedStyle(element).fontSize);
    // A zero size is how icon-only buttons hide their label.
    if (size > 0 && size < min - 0.01) found.add(`${size}px: ${text.slice(0, 40)}`);
  }
  return [...found];
}, minimum);

/** Elements past the right edge of the screen that no scrolling or clipping ancestor contains. */
const escaping = (page: Page) => page.evaluate(() => {
  const contained = (element: Element) => {
    for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowX !== "visible" && parent.getBoundingClientRect().right <= window.innerWidth + 0.5) return true;
    }
    return false;
  };
  return [...document.querySelectorAll("body *")]
    .filter((element) => element.checkVisibility() && element.getBoundingClientRect().right > window.innerWidth + 0.5 && !contained(element))
    .map((element) => `${element.tagName}.${element.getAttribute("class")}`);
});

const overflowOf = (page: Page, selector: string) => page.locator(selector).first().evaluate((element) => element.scrollWidth - element.clientWidth);

test("mobile workspace smoke: every label is readable and Large text fits a 375x812 phone", async ({ page, request }, testInfo) => {
  test.setTimeout(90_000);
  await page.setViewportSize(phone);
  const { key, task, agent, integration, finish } = await seed(request, await signIn(page));
  await page.route("**/webhook-deliveries?*", (route) => route.fulfill({ json: { deliveries: ["DELIVERED", "FAILED", "PENDING"].map((status, index) => ({
    id: `0000000${index}-0000-4000-8000-000000000000`, status, eventType: "task.assigned", projectKey: key, taskNumber: task.number, attemptCount: index + 1,
    lastError: status === "FAILED" ? "Receiver returned an error" : null, httpStatus: status === "FAILED" ? 500 : null, createdAt: new Date().toISOString(),
  })) } }));

  let headingSize = 0;
  for (const mode of ["comfortable", "large"] as const) {
    const scale = mode === "large" ? 1.08 : 1;
    const check = async (name: string) => {
      const shot = `${mode}-${name}.png`;
      await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/${shot}` : testInfo.outputPath(shot) });
      expect.soft(await smallText(page, 11), `${mode} ${name}: small text`).toEqual([]);
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${mode} ${name}: page overflow`).toBeLessThanOrEqual(0);
      expect.soft((await page.locator(".mobile-topbar").boundingBox())?.height, `${mode} ${name}: top bar height`).toBe(56);
      expect.soft(await escaping(page), `${mode} ${name}: elements past the screen edge`).toEqual([]);
    };

    /** The 11px floor is for badges only; metadata and buttons need 12px, and primary copy 14px. */
    const atLeast = async (target: Locator, minimum: number, name: string) => {
      const size = await target.first().evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
      expect.soft(size, `${mode} ${name}: font size`).toBeGreaterThanOrEqual(minimum * scale - 0.01);
    };

    await page.goto("/?settings=appearance");
    await page.getByRole("button", { name: mode === "large" ? /Large Extra readable/ : /Comfortable Balanced/ }).click();
    await expect(page.locator("html")).toHaveAttribute("data-text-size", mode);
    await check("settings-appearance");
    const heading = await page.getByRole("heading", { name: "Appearance" }).first().evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
    if (mode === "comfortable") headingSize = heading;
    else expect.soft(heading, "Large text enlarges headings").toBeCloseTo(headingSize * scale, 1);

    for (const tab of ["access", "deliveries"]) {
      await page.goto(`/?settings=agents&agent=${agent.id}&agentTab=${tab}`);
      await expect(page.getByText(tab === "access" ? "Phone token" : "Receiver returned an error").first()).toBeVisible();
      await page.getByText(tab === "access" ? "Phone token" : "Receiver returned an error").first().scrollIntoViewIfNeeded();
      await check(`settings-${tab}`);
    }

    await page.goto("/?settings=integrations");
    await page.getByRole("navigation", { name: "Integrations" }).getByRole("button", { name: integration.name }).click();
    await page.getByLabel("Token name").fill(`${mode} token`);
    await page.getByRole("button", { name: "Issue token" }).click();
    const copy = page.locator(".issued-token").getByRole("button", { name: "Copy" });
    const token = page.getByRole("article").filter({ hasText: `${mode} token` });
    await expect(token.locator("small")).toHaveText(/Never used · Expires/);
    // Centered, so the "Token issued" notice at the bottom does not cover it in the capture.
    await copy.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await check("settings-integrations");
    await atLeast(copy, 12, "integration Copy button");
    await atLeast(page.locator(".issued-token code"), 12, "integration token value");
    await atLeast(token.locator("small"), 12, "integration token metadata");

    await page.goto(`/?project=${key}&view=board`);
    await expect(page.getByRole("button", { name: /Readable phone labels/ }).first()).toBeVisible();
    await check("board");
    await atLeast(page.getByRole("heading", { name: "Readable phone labels" }), 14, "board card title");
    // The text setting must not resize the screen that fixed and full-height elements measure.
    expect.soft(await page.evaluate(() => {
      const box = (selector: string) => { const { x, y, width, height } = document.querySelector(selector)!.getBoundingClientRect(); return { x, y, width, height }; };
      return { zoom: getComputedStyle(document.body).zoom, body: document.body.offsetWidth, shell: box(".app-shell"), topbar: box(".mobile-topbar") };
    })).toEqual({ zoom: "1", body: phone.width, shell: { x: 0, y: 0, ...phone }, topbar: { x: 0, y: 0, width: phone.width, height: 56 } });

    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await expect(page.locator(".mobile-sidebar .profile-button small")).toBeInViewport();
    await expect.poll(async () => (await page.locator(".mobile-sidebar").boundingBox())?.x).toBe(0);
    await check("sidebar");

    await page.goto(`/?project=${key}&view=list`);
    await expect(page.getByText("Readable phone labels").first()).toBeVisible();
    await check("list");

    await page.goto(`/?project=${key}&view=phases`);
    await expect(page.getByText("Follow up on desktop").first()).toBeVisible();
    await check("phases");
    await atLeast(page.locator(".phase-list p"), 14, "phase goal");
    expect.soft(await overflowOf(page, ".content-area"), `${mode} phases: content overflow`).toBeLessThanOrEqual(0);

    await page.goto(`/?project=${key}&view=board`);
    await page.getByRole("button", { name: "View project members" }).click();
    await expect(page.getByRole("dialog").getByText(agent.name).last()).toBeVisible();
    await check("members");

    await page.goto(`/?project=${key}&task=${key}-${task.number}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Task name")).toHaveValue("Readable phone labels");
    const backdrop = await page.locator(".modal-backdrop").boundingBox();
    expect.soft(backdrop, `${mode} task: backdrop covers the screen`).toEqual({ x: 0, y: 0, ...phone });
    await check("task-details");
    for (const tab of ["Agents", "Updates"]) {
      await dialog.getByRole("tab", { name: new RegExp(`^${tab}`) }).click();
      await expect(dialog.getByText(tab === "Agents" ? "Checking label sizes at 375 pixels wide." : "Raised the smallest labels.").first()).toBeVisible();
      await check(`task-${tab.toLowerCase()}`);
      if (tab === "Updates") {
        const update = dialog.getByRole("article").filter({ hasText: "Raised the smallest labels." });
        await atLeast(update.locator("p"), 14, "update body");
        await atLeast(update.locator("time"), 12, "update time");
      }
    }
  }
  await finish();
});
