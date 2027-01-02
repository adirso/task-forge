import { test, expect } from "@playwright/test";

for (const suite of ["workspace browser smoke", "mobile workspace smoke"]) test(`${suite}: a provider limit is explained on the task and can be retried`, async ({ page, request }) => {
  const login = await request.post("/api/auth/login", { data: { email: "demo@taskforge.local", password: "demo1234" } });
  expect(login.ok()).toBeTruthy();
  const { token } = await login.json();
  const call = async (method: string, path: string, data?: unknown, credential = token) => {
    const result = await request.fetch(`/api${path}`, { method, headers: { authorization: `Bearer ${credential}` }, data });
    expect(result.ok(), `${method} ${path}: ${await result.text()}`).toBeTruthy();
    return result.status() === 204 ? null : result.json();
  };
  const suffix = Date.now().toString();
  const { project } = await call("POST", "/projects", { key: `R${suffix.slice(-6)}`, name: `Recovery browser verification ${suffix}` });
  const { user: agent } = await call("POST", "/users/agents", { name: `Limited agent ${suffix}` });
  await call("POST", `/projects/${project.id}/members`, { userId: agent.id, role: "MEMBER" });
  await call("PATCH", `/users/${agent.id}/webhook`, { webhookUrl: "https://smithy.example.com/hooks" });
  await call("POST", `/users/${agent.id}/webhook-secret/rotate`);
  const agentToken = (await call("POST", `/users/${agent.id}/tokens`, { name: "Runs", permissions: ["task:run"] })).token;
  const { task } = await call("POST", `/projects/${project.id}/tasks`, { title: "Survives a provider limit", assigneeId: agent.id });
  const { run } = await call("POST", `/tasks/${task.id}/runs`, { kind: "IMPLEMENTATION" });
  const claimed = (await call("POST", `/runs/${run.id}/claim`, {}, agentToken)).run;
  await call("POST", `/runs/${run.id}/defer`, { controlVersion: claimed.controlVersion, reason: "Usage limit reached.", retryAt: new Date(Date.now() + 2 * 3_600_000).toISOString() }, agentToken);

  await page.goto("/");
  await page.evaluate((value) => localStorage.setItem("taskforge_token", value), token);
  await page.goto(`/?view=board&project=${project.key}&task=${project.key}-${task.number}`);
  const notice = page.getByRole("note", { name: "Automatic recovery" });
  await expect(notice).toContainText("Waiting for a provider limit");
  await expect(notice).toContainText(/continues by itself at .+\(in 1h 59m\)/);
  await expect(notice).toContainText("Wait 1 of 8.");
  await expect(notice).toContainText("Usage limit reached.");
  await notice.getByRole("button", { name: "Retry now" }).click();
  await expect(notice).toHaveCount(0);
  const { runs } = await call("GET", `/tasks/${task.id}/runs`);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ id: run.id, status: "PENDING", retryAt: null });
});
