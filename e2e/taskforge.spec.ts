import { expect, test, type Page } from "@playwright/test";

const admin = { email: "demo@taskforge.local", password: "demo1234" };
const member = { email: "maya@taskforge.local", password: "demo1234" };
const projectName = "Browser QA Workspace";

async function signIn(page: Page, credentials = admin) {
  await page.goto("/");
  await page.getByLabel("Email address").fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator("main.workspace")).toBeVisible({ timeout: 15_000 });
}

async function createProject(page: Page, name = `${projectName} ${Date.now() % 10000}`, key = `E${Date.now() % 1000000}`) {
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await page.getByLabel("Project name").fill(name);
  await page.getByLabel("Key").fill(key);
  await page.getByLabel("Description").fill("Deterministic browser regression fixture");
  await page.getByRole("button", { name: "Create project", exact: true }).last().click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  return name;
}

async function openProjectSettings(page: Page) {
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await expect(page.getByRole("heading", { name: "Edit project" })).toBeVisible();
}

async function showAgentPerformance(page: Page) {
  const agent = { key: "a", name: "Codex", approvedTasks: 12, firstPassRate: 0.75, averageFixRounds: 0.3333, timedTasks: 12, medianApprovalMs: 9_000_000, finishedRuns: 31, failedRuns: 3, failedRunRate: 3 / 31, finishedTasks: 11, costedTasks: 0, averageCostMicros: null };
  const other = { key: "b", name: "Claude Code", approvedTasks: 9, firstPassRate: 0.8889, averageFixRounds: 0.1111, timedTasks: 9, medianApprovalMs: 13_500_000, finishedRuns: 24, failedRuns: 1, failedRunRate: 1 / 24, finishedTasks: 9, costedTasks: 7, averageCostMicros: 1_840_000 };
  const ranges: URLSearchParams[] = [];
  await page.route("**/api/projects/*/agent-performance?*", (route) => {
    ranges.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { performance: { agents: [agent, other], models: [{ ...other, key: "opus", name: "opus" }, { ...agent, key: null, name: null }], uncreditedTasks: 4 } } });
  });
  await page.getByRole("button", { name: "Dashboard", exact: true }).last().click();
  const section = page.getByRole("region", { name: "Agent performance" });
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByText("4 other tasks were approved or finished by people")).toBeVisible();
  return { section, ranges };
}

test.describe("workspace browser smoke", () => {
  test("agent performance compares agents and models for a chosen period", async ({ page }) => {
    await signIn(page);
    await createProject(page);
    const { section, ranges } = await showAgentPerformance(page);
    const codex = section.getByRole("row", { name: /Codex/ });
    await expect(codex).toContainText("75%");
    await expect(codex).toContainText("12 approved tasks");
    await expect(codex).toContainText("Unavailable");
    await expect(codex).not.toContainText("$0");
    await expect(section.getByRole("row", { name: /Claude Code/ })).toContainText("$1.84");
    await section.getByText("How this is measured").click();
    await expect(section.getByText("Who gets credit")).toBeVisible();

    await section.getByLabel("Compare").selectOption("models");
    await expect(section.getByRole("row", { name: /Model not reported/ })).toBeVisible();
    await section.getByLabel("Period").selectOption("all");
    await expect.poll(() => ranges.at(-1)?.toString()).toBe("");
    await section.getByLabel("Period").selectOption("custom");
    await section.getByLabel("From").fill("2026-05-04");
    await section.getByLabel("To", { exact: true }).fill("2026-05-03");
    await expect(section.getByRole("alert")).toContainText("From date must not be after");
    await section.getByLabel("To", { exact: true }).fill("2026-05-04");
    await expect.poll(() => { const range = ranges.at(-1)!; return Date.parse(range.get("to")!) - Date.parse(range.get("from")!); }).toBe(86_400_000);
  });

  test("login, project workflow, task editing, notes, attachment, and navigation", async ({ page }) => {
    await signIn(page);
    const createdProjectName = await createProject(page);
    await page.getByRole("button", { name: "View project members" }).click();
    await page.getByLabel("Add a person, agent, or integration").selectOption({ label: "Maya Chen · Human" });
    await page.getByRole("button", { name: "Add member" }).click();
    await expect(page.getByRole("dialog", { name: "Members & agents" }).getByText("Maya Chen", { exact: true })).toBeVisible();
    await page.getByRole("dialog", { name: "Members & agents" }).getByText("Close", { exact: true }).click();
    await openProjectSettings(page);

    await expect(page.getByText("Agent workflow", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Require independent review")).toBeChecked();
    await page.getByLabel("Required reviewer count").fill("2");
    await expect(page.getByLabel("Implementation Queue")).toHaveValue("TODO");
    await page.getByLabel("Implementation Queue").selectOption("IN_PROGRESS");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Project updated")).toBeVisible();
    await openProjectSettings(page);
    await expect(page.getByLabel("Required reviewer count")).toHaveValue("2");

    await page.getByRole("checkbox", { name: "Available status: Backlog" }).uncheck();
    await page.getByRole("checkbox", { name: "Available status: Refining" }).uncheck();
    await page.getByRole("checkbox", { name: "Available status: Ready for review" }).uncheck();
    await page.getByRole("checkbox", { name: "Available status: In review" }).uncheck();
    await page.getByRole("checkbox", { name: "Available status: Done" }).uncheck();
    await page.getByRole("checkbox", { name: "Available status: Cancelled" }).uncheck();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("heading", { name: createdProjectName })).toBeVisible();
    await expect(page.getByRole("region", { name: "Done tasks" })).toHaveCount(0);
    await openProjectSettings(page);
    await expect(page.getByRole("button", { name: "Enable default agent workflow" })).toBeVisible();
    await page.getByRole("button", { name: "Enable default agent workflow" }).click();
    await expect(page.getByText("Agent workflow enabled")).toBeVisible();

    await page.getByRole("button", { name: "Automations", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Automations", exact: true })).toBeVisible();
    await page.getByLabel("Rule name").fill("Route implementation agent");
    const automationRows = page.locator(".automation-rule-row");
    await automationRows.nth(0).locator("select").nth(1).selectOption("changed_to");
    await automationRows.nth(0).locator("select").nth(2).selectOption("TODO");
    await automationRows.nth(1).locator("select").nth(0).selectOption("assigneeId");
    await automationRows.nth(1).locator("select").nth(1).selectOption("actor");
    await page.getByRole("button", { name: "Create rule" }).click();
    await expect(page.getByText("Route implementation agent", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Board", exact: true }).click();

    await page.getByRole("button", { name: "Create task" }).first().click();
    await page.getByLabel("Task name").fill("Browser regression task");
    await page.getByLabel("Description").fill("Created through the browser smoke suite");
    await page.getByLabel("Definition of done").fill("Task can be edited and moved");
    await page.getByLabel("Task status").selectOption("TODO");
    await page.getByLabel("Task priority").selectOption("HIGH");
    const createButton = page.getByRole("dialog").getByRole("button", { name: "Create task", exact: true });
    await expect(createButton).toBeEnabled();
    await createButton.click();
    await expect(page.getByRole("button", { name: /E\d+-\d+: Browser regression task/ })).toBeVisible();

    await page.getByRole("button", { name: /E\d+-\d+: Browser regression task/ }).click();
    await page.getByLabel("Task name").fill("Edited browser regression task");
    await page.getByLabel("Task status").selectOption("IN_PROGRESS");
    await page.getByLabel("PR URL").fill("https://github.com/example/task-forge/pull/96");
    await page.getByLabel("PR title").fill("Autonomous delivery handoff");
    await page.getByRole("tab", { name: /Updates & activity/ }).click();
    await page.getByPlaceholder("Share progress, a decision, or a blocker…").fill("Browser note survived the edit flow");
    await page.getByRole("button", { name: "Post update" }).click();
    await page.getByRole("tab", { name: /Details & information/ }).click();
    await page.locator('input[type="file"]').setInputFiles({ name: "e2e.txt", mimeType: "text/plain", buffer: Buffer.from("attachment") });
    await expect(page.getByText("e2e.txt", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    for (const status of ["READY_FOR_REVIEW", "IN_REVIEW", "FIX_NEEDED", "FIX_IN_PROGRESS", "RE_REVIEW", "APPROVED"]) {
      await page.getByRole("button", { name: /E\d+-\d+: Edited browser regression task/ }).click();
      await page.getByLabel("Task status").selectOption(status);
      await page.getByRole("button", { name: "Save changes", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
    await page.getByRole("button", { name: /E\d+-\d+: Edited browser regression task/ }).click();
    await expect(page.getByRole("dialog").getByRole("link", { name: "Open PR" })).toHaveAttribute("href", "https://github.com/example/task-forge/pull/96");
    await page.getByRole("button", { name: "Close" }).click();

    await page.getByRole("button", { name: "List" }).click();
    await expect(page.getByRole("columnheader", { name: "Task" })).toBeVisible();
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await expect(page.getByRole("region", { name: "Approved tasks" })).toBeVisible();
  });

  test("permission-denied state is visible to a non-owner", async ({ page }) => {
    await signIn(page);
    const createdProjectName = await createProject(page);
    await page.getByRole("button", { name: "View project members" }).click();
    await page.getByLabel("Add a person, agent, or integration").selectOption({ label: "Maya Chen · Human" });
    await page.getByRole("button", { name: "Add member" }).click();
    await expect(page.getByRole("dialog", { name: "Members & agents" }).getByText("Maya Chen", { exact: true })).toBeVisible();
    await page.getByRole("dialog", { name: "Members & agents" }).getByText("Close", { exact: true }).click();
    await page.getByRole("button", { name: "Log out" }).click();
    await page.getByRole("button", { name: "Log out", exact: true }).last().click();
    await signIn(page, member);
    await page.getByRole("button", { name: new RegExp(`${createdProjectName}\\. Drag to reorder`) }).click();
    await page.getByRole("button", { name: "Project actions" }).click();
    await expect(page.getByRole("menuitem", { name: "Edit" })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "Delete" })).toHaveCount(0);
  });

  test("an implementation agent cannot self-review while an independent agent can approve", async ({ page, request }) => {
    await signIn(page);
    const adminToken = await page.evaluate(() => localStorage.getItem("taskforge_token"));
    expect(adminToken).toBeTruthy();
    const call = async (method: string, url: string, token: string, data?: unknown) => {
      const response = await request.fetch(url, { method, headers: { authorization: `Bearer ${token}` }, data });
      expect(response.ok(), `${method} ${url} returned ${response.status()}`).toBeTruthy();
      return response.status() === 204 ? null : response.json();
    };
    const suffix = String(Date.now());
    const implementer = (await call("POST", "/api/users/agents", adminToken!, { name: `Browser implementer ${suffix}` })).user;
    const reviewer = (await call("POST", "/api/users/agents", adminToken!, { name: `Browser reviewer ${suffix}` })).user;
    const project = (await call("POST", "/api/projects", adminToken!, { key: `R${Date.now() % 1000000}`, name: `Independent review ${suffix}`, description: "Browser-backed separation of duties", color: "#0052CC" })).project;
    for (const userId of [implementer.id, reviewer.id]) await call("POST", `/api/projects/${project.id}/members`, adminToken!, { userId, role: "MEMBER" });
    await call("PATCH", `/api/projects/${project.id}`, adminToken!, { reviewPolicy: { requireIndependentReview: true, requiredReviewerCount: 1, allowedReviewerAgentIds: [reviewer.id] } });
    const implementerToken = (await call("POST", `/api/users/${implementer.id}/tokens`, adminToken!, { name: "Browser implementation token", permissions: ["task:gate:approve", "task:run", "task:update:branch"] })).token;
    const reviewerToken = (await call("POST", `/api/users/${reviewer.id}/tokens`, adminToken!, { name: "Browser reviewer token", permissions: ["task:gate:approve"] })).token;
    const task = (await call("POST", `/api/projects/${project.id}/tasks`, adminToken!, { title: "Independent browser approval", status: "IN_REVIEW", assigneeId: implementer.id, branch: `agent/browser-review-${suffix}` })).task;
    const run = (await call("POST", `/api/tasks/${task.id}/runs`, adminToken!, { kind: "IMPLEMENTATION" })).run;
    await call("POST", `/api/runs/${run.id}/claim`, implementerToken, { leaseMs: 60_000 });
    const headSha = "5555555555555555555555555555555555555555";
    await call("PUT", `/api/runs/${run.id}/handoff`, implementerToken, { branch: task.branch, headSha, branchPublished: true, pullRequestUrl: "https://github.com/example/repo/pull/55", pullRequestTitle: "Independent browser approval", pullRequestState: "OPEN", status: "PUBLISHED" });
    await call("PUT", `/api/tasks/${task.id}/gate`, adminToken!, { headSha, requiredChecks: ["Quality"], checks: [{ name: "Quality", status: "PASS", headSha }] });

    const selfReview = await request.post(`/api/tasks/${task.id}/gate/approve`, { headers: { authorization: `Bearer ${implementerToken}` }, data: { headSha } });
    expect(selfReview.status()).toBe(403);
    expect((await selfReview.json()).error).toMatch(/implementing agent cannot approve/i);
    const independentReview = await call("POST", `/api/tasks/${task.id}/gate/approve`, reviewerToken, { headSha });
    expect(independentReview.gate.approvedHeadSha).toBe(headSha);
    expect(independentReview.gate.approvals.map((approval: { reviewerId: string }) => approval.reviewerId)).toEqual([reviewer.id]);
    await call("DELETE", `/api/projects/${project.id}`, adminToken!);
  });

  test("agents settings groups identity, access, routing, and danger for admins and blocks members", async ({ page, request }) => {
    await signIn(page, member);
    await page.getByRole("button", { name: "Settings" }).first().click();
    await page.getByRole("button", { name: "Agents" }).click();
    await expect(page.getByText("Administrator access required")).toBeVisible();
    await expect(page.getByRole("button", { name: "Create agent" })).toHaveCount(0);

    await page.getByRole("button", { name: "Log out" }).click();
    await page.getByRole("button", { name: "Log out", exact: true }).last().click();
    await signIn(page);
    const adminToken = await page.evaluate(() => localStorage.getItem("taskforge_token"));
    expect(adminToken).toBeTruthy();
    const suffix = String(Date.now());
    const agentResponse = await request.post("/api/users/agents", {
      headers: { authorization: `Bearer ${adminToken}` },
      data: { name: `Settings agent ${suffix}` },
    });
    expect(agentResponse.ok()).toBeTruthy();
    await page.reload();
    await page.getByRole("button", { name: "Settings" }).first().click();
    await page.getByRole("button", { name: "Agents" }).click();
    await page.getByRole("option", { name: new RegExp(`Settings agent ${suffix}`) }).click();
    const detail = page.getByLabel(new RegExp(`Settings agent ${suffix} settings`));
    await expect(detail.getByRole("heading", { name: "Identity" })).toBeVisible();
    await expect(detail.getByRole("tab", { name: "Access" })).toBeVisible();
    await expect(detail.getByRole("tab", { name: "Routing" })).toBeVisible();
    await expect(detail.getByRole("tab", { name: "Danger zone" })).toBeVisible();
    await detail.getByRole("tab", { name: "Access" }).click();
    await expect(detail.getByRole("heading", { name: "Access" })).toBeVisible();
    await expect(detail.getByLabel("Dispatch webhook URL")).toBeVisible();
    await expect(detail.getByLabel("Issue API token")).toBeVisible();
    await detail.getByRole("tab", { name: "Routing" }).click();
    await expect(detail.getByRole("heading", { name: "Routing" })).toBeVisible();
    await expect(detail.getByLabel("Routing capabilities")).toBeVisible();
    await detail.getByRole("tab", { name: "Danger zone" }).click();
    await expect(detail.getByRole("heading", { name: "Danger zone" })).toBeVisible();
    await expect(detail.getByRole("button", { name: new RegExp(`Delete Settings agent ${suffix}`) })).toBeVisible();
  });

  test("operators edit capability profiles and auto-route work", async ({ page, request }) => {
    test.setTimeout(60_000);
    await signIn(page);
    const adminToken = await page.evaluate(() => localStorage.getItem("taskforge_token"));
    expect(adminToken).toBeTruthy();
    const suffix = String(Date.now());
    const agentResponse = await request.post("/api/users/agents", { headers: { authorization: `Bearer ${adminToken}` }, data: { name: `Routing agent ${suffix}` } });
    expect(agentResponse.ok(), `create agent failed: ${agentResponse.status()} ${await agentResponse.text()}`).toBeTruthy();
    const agent = (await agentResponse.json()).user;
    await page.reload();
    await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Settings" }).first().click();
    await page.getByRole("button", { name: "Agents" }).click();
    await page.getByRole("option", { name: new RegExp(`Routing agent ${suffix}`) }).click();
    await expect(page.getByRole("heading", { name: "Identity", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Access" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Routing" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Danger zone" })).toBeVisible();
    await page.getByRole("tab", { name: "Routing" }).click();
    await expect(page.getByRole("heading", { name: "Routing", exact: true })).toBeVisible();
    await expect(page.getByLabel("Routing capabilities")).toBeVisible();
    await page.getByLabel("Provider").fill("fake-github");
    await page.getByLabel("Model").fill("deterministic-v1");
    await page.getByLabel("Skills").fill("typescript, browser");
    await page.getByLabel("Repository access").fill("github.com/example/browser-routing");
    await page.getByLabel("Health").selectOption("HEALTHY");
    await page.getByRole("button", { name: "Save capabilities" }).click();
    await expect(page.getByText("Capability profile saved")).toBeVisible();
    await page.getByRole("tab", { name: "Access" }).click();
    await expect(page.getByRole("heading", { name: "Access", exact: true })).toBeVisible();
    await page.getByLabel("Token name").fill(`Browser token ${suffix}`);
    await page.getByRole("button", { name: "Issue token" }).click();
    await expect(page.getByText("Copy this token now")).toBeVisible();
    await expect(page.getByText("Token issued")).toBeVisible();
    await expect(page.locator("code").filter({ hasText: /^tf_/ })).toBeVisible();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:5174" });
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => undefined,
          readText: async () => "",
        },
      });
    });
    const issuedToken = page.locator(".issued-token").filter({ hasText: "Copy this token now" });
    await issuedToken.getByRole("button", { name: "Copy", exact: true }).click();
    await expect(issuedToken.getByRole("button", { name: "Copied", exact: true })).toBeVisible();

    const projectResponse = await request.post("/api/projects", { headers: { authorization: `Bearer ${adminToken}` }, data: { key: `A${Date.now() % 1000000}`, name: `Routing workspace ${suffix}`, description: "Browser routing coverage", repoUrl: "https://github.com/example/browser-routing", color: "#6554C0" } });
    expect(projectResponse.ok(), `create project failed: ${projectResponse.status()} ${await projectResponse.text()}`).toBeTruthy();
    const project = (await projectResponse.json()).project;
    expect((await request.post(`/api/projects/${project.id}/members`, { headers: { authorization: `Bearer ${adminToken}` }, data: { userId: agent.id, role: "MEMBER" } })).ok()).toBeTruthy();
    const taskResponse = await request.post(`/api/projects/${project.id}/tasks`, { headers: { authorization: `Bearer ${adminToken}` }, data: { title: "Browser auto-route task", type: "FEATURE" } });
    expect(taskResponse.ok()).toBeTruthy();
    await page.reload();
    await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible();
    await page.getByRole("button", { name: new RegExp(`Routing workspace ${suffix}.*Drag to reorder`) }).click();
    await page.getByRole("button", { name: /Browser auto-route task/ }).click();
    await page.getByLabel("Required agent skills").fill("browser");
    await page.getByRole("button", { name: "Auto-route", exact: true }).click();
    await expect(page.getByRole("dialog").locator("label").filter({ hasText: "Assignee" }).locator("select")).toHaveValue(agent.id);
    await request.delete(`/api/projects/${project.id}`, { headers: { authorization: `Bearer ${adminToken}` } });
  });

  test("shows dependency blockers and configures cancellation semantics", async ({ page }) => {
    await signIn(page);
    const projectKey = `D${Date.now() % 1000000}`;
    await createProject(page, `Dependency Workspace ${Date.now() % 10000}`, projectKey);

    await page.getByRole("button", { name: "Create task" }).first().click();
    await page.getByLabel("Task name").fill("Dependency blocker");
    await page.getByLabel("Task status").selectOption("TODO");
    await page.getByRole("dialog").getByRole("button", { name: "Create task", exact: true }).click();
    await expect(page.getByRole("button", { name: new RegExp(`${projectKey}-\\d+: Dependency blocker`) })).toBeVisible();

    await page.getByRole("button", { name: "Create task" }).first().click();
    await page.getByLabel("Task name").fill("Blocked dependent task");
    await page.getByLabel("Task status").selectOption("TODO");
    await page.getByRole("button", { name: "Select a task dependency…" }).click();
    await page.getByRole("listbox", { name: "Available dependencies" }).getByRole("option", { name: /Dependency blocker/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Create task", exact: true }).click();
    await expect(page.getByText(new RegExp(`Waiting for dependencies: ${projectKey}-\\d+ \\(TODO\\)`))).toBeVisible();

    await openProjectSettings(page);
    const cancellationPolicy = page.getByLabel("Cancelled tasks satisfy dependencies");
    await expect(cancellationPolicy).toBeChecked();
    await cancellationPolicy.uncheck();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Project updated")).toBeVisible();
    await openProjectSettings(page);
    await expect(page.getByLabel("Cancelled tasks satisfy dependencies")).not.toBeChecked();
  });

  test("shows live, stalled, failed, and completed Smithy run observability", async ({ page }) => {
    await signIn(page);
    await createProject(page, `Observability Workspace ${Date.now() % 10000}`, `O${Date.now() % 1000000}`);
    await page.getByRole("button", { name: "Create task" }).first().click();
    await page.getByLabel("Task name").fill("Browser observability task");
    await page.getByLabel("Description").fill("Run observability fixture");
    await page.getByLabel("Definition of done").fill("Run health is visible");
    await page.getByLabel("Task status").selectOption("TODO");
    await page.getByRole("dialog").getByRole("button", { name: "Create task", exact: true }).click();
    await expect(page.getByRole("button", { name: /Browser observability task/ })).toBeVisible();

    const now = Date.now();
    const controls = { controlState: "ACTIVE", controlVersion: 1, assignedAgentId: null, inputRequest: null, inputResponse: null, inputRequestedAt: null, inputAnsweredAt: null, takeoverById: null };
    await page.route("**/api/tasks/*/runs", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ runs: [
      { ...controls, id: "00000000-0000-4000-8000-000000000701", taskId: "task", projectId: "project", requestedById: "agent", kind: "IMPLEMENTATION", status: "RUNNING", attemptCount: 1, maxAttempts: 3, leaseOwner: "smithy", leaseExpiresAt: new Date(now + 120000).toISOString(), heartbeatAt: new Date(now - 30000).toISOString(), timeoutAt: new Date(now + 300000).toISOString(), lastError: null, createdAt: new Date(now - 60000).toISOString(), updatedAt: new Date(now - 30000).toISOString(), completedAt: null },
      { ...controls, id: "00000000-0000-4000-8000-000000000702", taskId: "task", projectId: "project", requestedById: "agent", kind: "FIX", status: "RUNNING", attemptCount: 2, maxAttempts: 3, leaseOwner: "smithy", leaseExpiresAt: new Date(now - 1000).toISOString(), heartbeatAt: new Date(now - 180000).toISOString(), timeoutAt: new Date(now + 300000).toISOString(), lastError: null, createdAt: new Date(now - 240000).toISOString(), updatedAt: new Date(now - 180000).toISOString(), completedAt: null },
      { ...controls, id: "00000000-0000-4000-8000-000000000703", taskId: "task", projectId: "project", requestedById: "agent", kind: "REVIEW", status: "FAILED", attemptCount: 2, maxAttempts: 3, leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, timeoutAt: null, lastError: "Provider exited", createdAt: new Date(now - 300000).toISOString(), updatedAt: new Date(now - 240000).toISOString(), completedAt: new Date(now - 240000).toISOString() },
      { ...controls, id: "00000000-0000-4000-8000-000000000704", taskId: "task", projectId: "project", requestedById: "agent", kind: "RE_REVIEW", status: "SUCCEEDED", attemptCount: 1, maxAttempts: 3, leaseOwner: null, leaseExpiresAt: null, heartbeatAt: new Date(now - 600000).toISOString(), timeoutAt: null, lastError: null, createdAt: new Date(now - 600000).toISOString(), updatedAt: new Date(now - 500000).toISOString(), completedAt: new Date(now - 500000).toISOString() },
      { ...controls, id: "00000000-0000-4000-8000-000000000705", taskId: "task", projectId: "project", requestedById: "agent", kind: "IMPLEMENTATION", status: "RUNNING", controlState: "WAITING_FOR_INPUT", controlVersion: 2, inputRequest: "Choose the deployment region", attemptCount: 1, maxAttempts: 3, leaseOwner: null, leaseExpiresAt: null, heartbeatAt: new Date(now - 30000).toISOString(), timeoutAt: null, lastError: null, createdAt: new Date(now - 60000).toISOString(), updatedAt: new Date(now - 30000).toISOString(), completedAt: null },
    ] }) }));
    let intervention: unknown = null;
    await page.route("**/api/runs/*/interventions", async (route) => {
      intervention = route.request().postDataJSON();
      return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ duplicate: false, run: { ...controls, id: "00000000-0000-4000-8000-000000000705", taskId: "task", projectId: "project", requestedById: "agent", kind: "IMPLEMENTATION", status: "PENDING", controlVersion: 3, inputResponse: "Use eu-west-1", attemptCount: 1, maxAttempts: 3, leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, timeoutAt: null, lastError: null, createdAt: new Date(now - 60000).toISOString(), updatedAt: new Date().toISOString(), completedAt: null } }) });
    });
    await page.route("**/api/tasks/*/agent-logs*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agentLogs: [
      { id: "log-701", taskId: "task", runId: "00000000-0000-4000-8000-000000000701", provider: "codex", stream: "stdout", category: "output", sequence: 3, eventId: null, content: "Waiting for permission to continue", createdAt: new Date(now - 10000).toISOString() },
      { id: "log-702", taskId: "task", runId: "00000000-0000-4000-8000-000000000702", provider: "codex", stream: "stderr", category: "output", sequence: 2, eventId: null, content: "Last stalled output", createdAt: new Date(now - 180000).toISOString() },
    ], page: { limit: 100, hasMore: false, nextCursor: null } }) }));
    await page.route("**/api/tasks/*/artifacts*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ artifacts: [{
      id: "artifact-701", runId: "00000000-0000-4000-8000-000000000701", taskId: "task", projectId: "project",
      headSha: "abcdef1234567890abcdef1234567890abcdef12", type: "TEST_RESULT", name: "API integration tests", mediaType: "application/json", size: 128,
      contentHash: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef", metadata: { command: "npm test", status: "PASS" },
      createdById: "agent", createdAt: new Date(now - 5000).toISOString(), downloadUrl: "/api/artifacts/artifact-701/content",
    }] }) }));
    await page.getByRole("button", { name: /Browser observability task/ }).click();
    await page.getByRole("tab", { name: /Agents/ }).click();
    await expect(page.getByText("Agent runs")).toBeVisible();
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    await expect(page.getByText("Lease expired", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog").getByText("Failed", { exact: true })).toBeVisible();
    await expect(page.getByText("Completed", { exact: true })).toBeVisible();
    await expect(page.getByText("Needs input", { exact: true })).toBeVisible();
    await expect(page.locator(".task-agent-artifacts").getByText("Evidence & provenance")).toBeVisible();
    await expect(page.getByText("API integration tests", { exact: true })).toBeVisible();
    await expect(page.getByText(/abcdef123456.*sha256:1234567890ab/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Pause" }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry" }).first()).toBeVisible();
    await expect(page.getByLabel("Reassign IMPLEMENTATION run").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Take over" }).first()).toBeVisible();
    await expect(page.getByRole("paragraph").filter({ hasText: "Choose the deployment region" })).toBeVisible();
    await page.getByLabel("Answer IMPLEMENTATION run").fill("Use eu-west-1");
    await page.getByRole("button", { name: "Answer & resume" }).click();
    expect(intervention).toEqual({ action: "ANSWER", controlVersion: 2, input: "Use eu-west-1" });
    await expect(page.getByText("Decision v3", { exact: true })).toBeVisible();
    await expect(page.getByText("Provider response timeline", { exact: false }).first()).toBeVisible();
  });

  test("confirms, safely retries, and hides the force-cycle action after success", async ({ page }) => {
    await signIn(page);
    await createProject(page, `Cycle limit Workspace ${Date.now() % 10000}`, `C${Date.now() % 1000000}`);
    await page.getByRole("button", { name: "Create task" }).first().click();
    await page.getByLabel("Task name").fill("Cycle limited task");
    await page.getByLabel("Task status").selectOption("FAILED");
    await page.getByRole("dialog").getByRole("button", { name: "Create task", exact: true }).click();
    await expect(page.getByRole("button", { name: /Cycle limited task/ })).toBeVisible();

    let forceAttempts = 0;
    await page.route("**/api/tasks/*/runs", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ runs: Array.from({ length: 6 }, (_, index) => ({ id: `run-${index}`, taskId: "task", projectId: "project", requestedById: "agent", kind: "IMPLEMENTATION", status: "FAILED", attemptCount: 1, maxAttempts: 3, leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, timeoutAt: null, lastError: "Cycle failed", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() })), cycle: { count: 6, limit: 6, limitFailure: true } }) }));
    await page.route("**/api/tasks/*/agent-logs*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agentLogs: [{ id: "limit-log", taskId: "task", runId: null, provider: "codex", stream: "system", category: "lifecycle", sequence: 1, eventId: "event:1:failure", content: "Task has reached the maximum autonomous delivery cycle limit", createdAt: new Date().toISOString() }], page: { limit: 100, hasMore: false, nextCursor: null } }) }));
    await page.route("**/api/tasks/*/runs/force-cycle", (route) => {
      forceAttempts += 1;
      if (forceAttempts === 1) return route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "token=tf_private secret=do-not-show" }) });
      return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ cycle: { count: 6, limit: 7, limitFailure: false }, duplicate: true }) });
    });
    await page.getByRole("button", { name: /Cycle limited task/ }).click();
    await page.getByRole("tab", { name: /Agents/ }).click();
    const forceButton = page.getByRole("button", { name: "Force one additional cycle" });
    await expect(forceButton).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await forceButton.click();
    await expect(page.getByText(/grant is safe to retry/i)).toBeVisible();
    await expect(page.getByText(/tf_private|do-not-show/)).toHaveCount(0);
    page.once("dialog", (dialog) => dialog.accept());
    await forceButton.click();
    await expect(forceButton).toHaveCount(0);
    expect(forceAttempts).toBe(2);
  });

  test("scopes delivery checkpoint failures to project tasks", async ({ page }) => {
    await page.route("**/api/delivery-monitor/health", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      monitor: { status: "stale", lastSweepAt: "2026-08-28T06:00:00.000Z", activeLeaseCount: 1, processedCount: 7, nextRetryAt: "2026-08-28T06:10:00.000Z", failures: [{ runId: "00000000-0000-4000-8000-000000000801", taskId: "00000000-0000-4000-8000-000000000802", pullRequestUrl: "https://github.com/example/repo/pull/8", retryCount: 2, nextRetryAt: "2026-08-28T06:10:00.000Z", lastObservedAt: "2026-08-28T06:00:00.000Z", state: "OPEN", errorCategory: "RATE_LIMIT" }] },
      activeLeases: [{ runId: "00000000-0000-4000-8000-000000000801", ownerId: "monitor-1", acquiredAt: "2026-08-28T05:59:00.000Z", expiresAt: "2026-08-28T06:02:00.000Z" }],
    }) }));
    await signIn(page);
    await page.getByRole("button", { name: /TaskForge.*Drag to reorder/ }).click();
    await page.getByRole("button", { name: "Dashboard", exact: true }).click();
    const card = page.locator(".widget-card").filter({ hasText: "Delivery checkpoints" });
    await expect(card).toBeVisible();
    await expect(card.getByText(/Service state: stale \(global\)/)).toBeVisible();
    await expect(card.getByText("No failed delivery checkpoints for this project.")).toBeVisible();
    await expect(card.getByText("RATE_LIMIT")).toHaveCount(0);
    await expect(card.getByText("monitor-1")).toHaveCount(0);
  });

  test("reviews immutable agent plans before creating their task graph", async ({ page }) => {
    await signIn(page);
    const key = `P${Date.now() % 1000000}`;
    await createProject(page, `Planning Workspace ${Date.now() % 10000}`, key);
    await page.getByRole("button", { name: "Create task" }).first().click();
    await page.getByLabel("Task name").fill("Decompose delivery work");
    await page.getByRole("dialog").getByRole("button", { name: "Create task", exact: true }).click();
    const plans = [
      { id: "plan-reject", taskId: "task", sourceRunId: "00000000-0000-4000-8000-000000000201", version: 1, status: "PROPOSED", summary: "First proposal", risks: ["Unbounded scope"], acceptanceEvidence: ["Review complete"], requiresApproval: true, items: [{ key: "large", title: "One large task", description: "Implement the entire workflow at once.", definitionOfDone: "All planning behavior ships in one task.", type: "FEATURE", priority: "MEDIUM", estimatePoints: 8, dependencyKeys: [] }], createdTaskIds: {}, proposedById: "agent", reviewedById: null, reviewComment: null, createdAt: new Date().toISOString(), reviewedAt: null },
      { id: "plan-approve", taskId: "task", sourceRunId: "00000000-0000-4000-8000-000000000202", version: 2, status: "PROPOSED", summary: "Split into executable work", acceptanceCriteria: ["Preserve existing exports"], risks: [], acceptanceEvidence: ["Browser coverage"], requiresApproval: true, items: [{ key: "schema", title: "Create schema", description: "Persist immutable plan versions.", definitionOfDone: "SQLite and MySQL migrations pass.", type: "INFRA", priority: "HIGH", estimatePoints: 2, dependencyKeys: [] }, { key: "ui", title: "Build plan UI", description: "Render the complete proposal for reviewers.", definitionOfDone: "Reviewers can inspect descriptions and acceptance criteria.", type: "FEATURE", priority: "MEDIUM", estimatePoints: 3, dependencyKeys: ["schema"] }], createdTaskIds: {}, proposedById: "agent", reviewedById: null, reviewComment: null, createdAt: new Date().toISOString(), reviewedAt: null },
    ];
    await page.route("**/api/tasks/*/plans**", async (route) => {
      const request = route.request();
      if (request.method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ plans }) });
      const plan = plans.find((candidate) => request.url().includes(candidate.id))!;
      const action = (request.postDataJSON() as { action: "APPROVE" | "REJECT" }).action;
      plan.status = action === "APPROVE" ? "APPROVED" : "REJECTED";
      if (action === "APPROVE") plan.createdTaskIds = { schema: "task-schema", ui: "task-ui" };
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ plan, duplicate: false }) });
    });
    await page.getByRole("button", { name: /Decompose delivery work/ }).click();
    await page.getByRole("tab", { name: /Plans/ }).click();
    await expect(page.getByText("Split into executable work")).toBeVisible();
    await expect(page.getByText("Approval keeps existing criteria and adds only new requirements.")).toBeVisible();
    await expect(page.getByText("Persist immutable plan versions.")).toBeVisible();
    await expect(page.getByText("SQLite and MySQL migrations pass.")).toBeVisible();
    await expect(page.getByText("Reviewers can inspect descriptions and acceptance criteria.")).toBeVisible();
    await expect(page.getByText("Depends on schema")).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator(".plan-item").filter({ hasText: "First proposal" }).getByRole("button", { name: "Reject" }).click();
    await expect(page.locator(".plan-item").filter({ hasText: "First proposal" }).getByText("REJECTED")).toBeVisible();
    let taskRefreshes = 0;
    await page.route("**/api/projects/*/tasks*", async (route) => {
      if (route.request().method() === "GET") taskRefreshes += 1;
      await route.continue();
    });
    await page.locator(".plan-item").filter({ hasText: "Split into executable work" }).getByRole("button", { name: "Approve & create tasks" }).click();
    await expect(page.getByText("2 executable tasks created")).toBeVisible();
    await expect(page.getByText("task-schema", { exact: true })).toBeVisible();
    await expect(page.getByText("task-ui", { exact: true })).toBeVisible();
    await expect.poll(() => taskRefreshes).toBeGreaterThan(0);
  });
});

test.describe("mobile workspace smoke", () => {
  test("agent performance fits a phone screen", async ({ page }) => {
    await signIn(page);
    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await page.getByRole("complementary", { name: "Mobile navigation" }).getByRole("button", { name: /TaskForge.*Drag to reorder/ }).click();
    const { section } = await showAgentPerformance(page);
    await expect(section.getByText("Unavailable").first()).toBeVisible();
    const overflow = await section.evaluate((element) => [element, ...element.querySelectorAll("table, td, select")].some((item) => item.getBoundingClientRect().right > window.innerWidth));
    expect(overflow).toBe(false);
  });

  test("mobile navigation and task editing remain usable", async ({ page }) => {
    await signIn(page);
    await page.getByRole("button", { name: "Open navigation menu" }).click();
    const mobileNav = page.getByRole("complementary", { name: "Mobile navigation" });
    await expect(mobileNav.getByRole("button", { name: "Create project" })).toBeVisible();
    await mobileNav.getByRole("button", { name: /TaskForge.*Drag to reorder/ }).click();
    await expect(page.getByRole("heading", { name: "TaskForge" })).toBeVisible();
    await page.getByRole("button", { name: "Create task" }).first().click();
    const createDialog = page.getByRole("dialog");
    await createDialog.getByLabel("Task name").fill("Mobile browser task");
    await createDialog.getByLabel("Description").fill("Created on mobile");
    await createDialog.getByLabel("Definition of done").fill("Edited on mobile");
    await createDialog.getByLabel("Task status").selectOption("TODO");
    await createDialog.getByLabel("Task priority").selectOption("MEDIUM");
    const mobileCreateButton = createDialog.getByRole("button", { name: "Create task", exact: true });
    await expect(mobileCreateButton).toBeEnabled();
    await mobileCreateButton.click();
    await page.getByRole("button", { name: /TF-\d+: Mobile browser task/ }).last().click();
    const editDialog = page.getByRole("dialog");
    await editDialog.getByLabel("Task name").fill("Edited mobile browser task");
    await editDialog.getByLabel("Task status").selectOption("IN_PROGRESS");
    await editDialog.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});


test("workspace browser smoke: create a project from a source", async ({ page }, testInfo) => {
  await signIn(page);
  const sourceName = await createProject(page, "Source for project copy", "BRSRC");
  await page.getByRole("button", { name: "View project members" }).click();
  await page.getByLabel("Add a person, agent, or integration").selectOption({ label: "Maya Chen · Human" });
  await page.getByRole("button", { name: "Add member" }).click();
  await expect(page.getByRole("dialog", { name: "Members & agents" }).getByText("Maya Chen", { exact: true })).toBeVisible();
  await page.getByRole("dialog", { name: "Members & agents" }).getByText("Close", { exact: true }).click();
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await page.getByLabel("Based on project").selectOption({ label: `${sourceName} (BRSRC)` });
  await page.getByLabel("Project name").fill(sourceName);
  await page.getByLabel("Key", { exact: true }).fill("BRCPY");
  await page.getByRole("dialog").getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Project name is already in use", { exact: true })).toBeVisible();
  await page.getByLabel("Project name").fill("Browser copied project");
  await page.screenshot({ path: testInfo.outputPath("project-copy-form.png") });
  await page.getByRole("dialog").getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Browser copied project" })).toBeVisible();
  await expect(page.getByText("Project created with members, automations, and workflow settings copied", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "View project members" }).click();
  await expect(page.getByRole("dialog", { name: "Members & agents" }).getByText("Maya Chen", { exact: true })).toBeVisible();
});

test("workspace browser smoke: copy selected automations and report incompatible rules", async ({ page }, testInfo) => {
  await signIn(page);
  const destination = await createProject(page, "Copy destination", "COPYDST");
  await createProject(page, "Copy source", "COPYSRC");
  await page.getByRole("button", { name: "Automations", exact: true }).click();
  await page.getByLabel("Rule name").fill("Portable automation");
  const rows = page.locator(".automation-rule-row");
  await rows.nth(0).locator("select").nth(2).selectOption("TODO");
  await page.getByRole("button", { name: "Create rule" }).click();
  await expect(page.getByLabel("Select Portable automation for copying")).toBeVisible();
  await page.getByLabel("Rule name").fill("Source phase automation");
  await rows.nth(0).locator("select").nth(0).selectOption("phaseId");
  await rows.nth(0).locator("select").nth(2).selectOption({ index: 1 });
  await page.getByRole("button", { name: "Create rule" }).click();
  const copyButton = page.getByRole("button", { name: "Copy selected (0)", exact: true });
  await expect(copyButton).toBeDisabled();
  await page.getByLabel("Destination project").selectOption({ label: destination });
  await page.getByLabel("Select Portable automation for copying").check();
  await page.getByLabel("Select Source phase automation for copying").check();
  await page.getByRole("button", { name: "Copy selected (2)", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Copied 1 automation(s) to Copy destination. 1 failed.");
  await expect(page.getByRole("status")).toContainText("referenced phase is not in the destination project");
  await expect(page.getByLabel("Select Portable automation for copying")).not.toBeChecked();
  await expect(page.getByLabel("Select Source phase automation for copying")).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("automation-copy.png"), fullPage: true });
});
