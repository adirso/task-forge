import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const admin = { email: "demo@taskforge.local", password: "demo1234" };
/** One second of a 64x48 VP8 test pattern. */
const RECORDING = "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";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email address").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible({ timeout: 15_000 });
  return (await page.evaluate(() => localStorage.getItem("taskforge_token")))!;
}

/** Upload real captures and check the task shows them as Before and After. */
async function showProof(page: Page, request: APIRequestContext, prefix: string, shot: string) {
  const token = await signIn(page);
  const suffix = String(Date.now() % 1000000);
  const key = `${prefix}${suffix}`;
  const call = async (method: string, url: string, data?: unknown) => {
    const response = await request.fetch(`/api${url}`, { method, data, headers: { authorization: `Bearer ${token}` } });
    expect(response.ok(), `${method} ${url}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? null : response.json();
  };
  const { project } = await call("POST", "/projects", { key, name: `Proof QA ${suffix}`, description: "", color: "#6554C0" });
  const { task } = await call("POST", `/projects/${project.id}/tasks`, { title: "Proven work", status: "IN_PROGRESS" });
  const { run } = await call("POST", `/tasks/${task.id}/runs`, { kind: "IMPLEMENTATION" });
  const upload = (name: string, stage: string, mediaType: string, data: string, headSha = "a".repeat(40)) => call("POST", `/runs/${run.id}/artifacts`, { type: "SCREENSHOT", name, headSha, mediaType, data, metadata: { stage } });
  const image = async (color: string) => {
    await page.evaluate((value) => { document.documentElement.style.border = `12px solid ${value}`; }, color);
    return (await page.screenshot()).toString("base64");
  };
  await upload("Older capture", "AFTER", "image/png", await image("purple"), "b".repeat(40));
  await upload("Original header", "BEFORE", "image/png", await image("red"));
  await upload("New header", "AFTER", "image/png", await image("green"));
  await upload("New header recording", "AFTER", "video/webm", RECORDING);

  await page.goto(`/?project=${key}`);
  await page.getByRole("button", { name: /Proven work/ }).first().click();
  await page.getByRole("tab", { name: /Agents/ }).click();
  const proof = page.getByRole("region", { name: "Visual proof" });
  await expect(proof.getByText("Commit aaaaaaaaaaaa")).toBeVisible();
  const before = proof.getByRole("group", { name: "Before" }).getByRole("img", { name: "Original header" });
  const after = proof.getByRole("group", { name: "After" }).getByRole("img", { name: "New header", exact: true });
  for (const picture of [before, after]) await expect.poll(() => picture.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
  await expect(proof.getByText("Older capture")).toHaveCount(0);
  const video = proof.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(0);
  await video.evaluate(async (element: HTMLVideoElement) => { element.muted = true; await element.play(); });
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await proof.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot });
  await call("POST", `/projects/${project.id}/archive`);
}

test.describe("workspace browser smoke", () => {
  test("a task shows before and after captures and plays recordings", async ({ page, request }, testInfo) => {
    await showProof(page, request, "VP", testInfo.outputPath("visual-proof.png"));
  });
});

test.describe("mobile workspace smoke", () => {
  test("visual proof fits a phone screen", async ({ page, request }, testInfo) => {
    await showProof(page, request, "VM", testInfo.outputPath("visual-proof.png"));
  });
});
