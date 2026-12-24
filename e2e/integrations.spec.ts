import { expect, test } from "@playwright/test";

test("workspace browser smoke: an administrator creates a read-only integration and adds it to a project", async ({ page, request }) => {
  const name = `Reports ${Date.now()}`;
  await page.goto("/");
  await page.getByLabel("Email").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible();
  await page.goto("/?settings=integrations");

  await page.getByRole("button", { name: "New integration" }).first().click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create integration" }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();

  await page.getByRole("button", { name: "Issue token" }).click();
  const token = (await page.locator(".issued-token code").textContent())!;
  expect(token).toMatch(/^tf_/);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const revoke = page.getByRole("button", { name: "Revoke Read-only token" });
    await revoke.scrollIntoViewIfNeeded();
    const card = (await page.getByLabel("Issue integration token").locator("xpath=ancestor::section[1]").boundingBox())!;
    const button = (await revoke.boundingBox())!;
    expect(button.x + button.width, `revoke button fits at ${width}px`).toBeLessThanOrEqual(Math.min(width, card.x + card.width));
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/integrations-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  const headers = { authorization: `Bearer ${token}` };
  expect((await (await request.get("/api/projects", { headers })).json()).projects).toEqual([]);

  const jwt = await page.evaluate(() => localStorage.getItem("taskforge_token"));
  const admin = { authorization: `Bearer ${jwt}` };
  const users = (await (await request.get("/api/users", { headers: admin })).json()).users as Array<{ id: string; name: string }>;
  const integration = users.find((user) => user.name === name)!;
  const project = (await (await request.get("/api/projects", { headers: admin })).json()).projects[0] as { id: string; key: string };
  expect((await request.post(`/api/projects/${project.id}/members`, { headers: admin, data: { userId: integration.id } })).status()).toBe(204);
  expect((await (await request.get("/api/projects", { headers })).json()).projects).toHaveLength(1);
  expect((await request.post(`/api/projects/${project.id}/tasks`, { headers, data: { title: "Nope" } })).status()).toBe(403);

  const task = (await (await request.get(`/api/projects/${project.id}/tasks`, { headers: admin })).json()).tasks[0] as { number: number };
  await page.goto(`/?project=${project.key}&task=${project.key}-${task.number}`);
  const assignee = page.getByRole("dialog").getByLabel("Assignee");
  await expect(assignee).toBeVisible();
  await expect(assignee.locator("option", { hasText: name })).toHaveCount(0);
});
