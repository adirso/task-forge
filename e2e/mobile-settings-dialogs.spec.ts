import { expect, test, type Locator, type Page } from "@playwright/test";

const phone = { width: 375, height: 812 };
/** Roughly what is left of a phone screen while browser bars or a keyboard are showing. */
const shortPhone = { width: 375, height: 420 };
const builderAgent = "33333333-3333-4333-8333-333333333333";
const seededTask = "00000002-0000-4000-8000-000000000002";

async function signIn(page: Page) {
  await page.setViewportSize(phone);
  await page.goto("/");
  await page.getByLabel("Email address").fill("demo@taskforge.local");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /continue/i }).click();
  await expect(page.locator(".dashboard-fab-area")).toBeVisible({ timeout: 15_000 });
}

/** Calls the API as the signed-in user. */
const call = <T>(page: Page, method: string, url: string, body?: unknown) => page.evaluate(async (input) => {
  const response = await fetch(input.url, {
    method: input.method,
    headers: { authorization: `Bearer ${localStorage.getItem("taskforge_token")}`, ...(input.body ? { "content-type": "application/json" } : {}) },
    body: input.body ? JSON.stringify(input.body) : undefined,
  });
  if (!response.ok) throw new Error(`${input.method} ${input.url} returned ${response.status}`);
  return response.status === 204 ? null : response.json();
}, { method, url, body }) as Promise<T>;

async function expectNoSidewaysOverflow(page: Page, label: string) {
  const wide = await page.locator("main.workspace").evaluate((main) => {
    const inStrip = (element: Element) => {
      for (let parent = element.parentElement; parent && parent !== main; parent = parent.parentElement) {
        if (["auto", "scroll"].includes(getComputedStyle(parent).overflowX) && parent.scrollWidth > parent.clientWidth) return true;
      }
      return false;
    };
    return [...main.querySelectorAll("*")]
      .filter((element) => element.getBoundingClientRect().right > window.innerWidth + 1 && !inStrip(element))
      .map((element) => `${element.tagName} ${element.textContent?.slice(0, 40)}`);
  });
  expect(wide, label).toEqual([]);
}

async function expectTouchHeight(controls: Locator, minimum = 44) {
  expect(await controls.count()).toBeGreaterThan(0);
  for (const control of await controls.all()) {
    expect((await control.boundingBox())!.height, await control.innerText()).toBeGreaterThanOrEqual(minimum);
  }
}

/** The dialog stays inside the screen, and its footer buttons can be tapped, on a tall and on a short screen. */
async function expectDialogFits(page: Page, dialog: Locator) {
  for (const size of [shortPhone, phone]) {
    await page.setViewportSize(size);
    await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    const buttons = dialog.locator("footer button");
    await expectTouchHeight(buttons);
    for (const button of await buttons.all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
      expect(await button.evaluate((element) => {
        const area = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(area.left + area.width / 2, area.top + area.height / 2));
      }), `${await button.innerText()} is covered`).toBe(true);
    }
  }
}

async function openProjectAction(page: Page, name: string) {
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name }).click();
}

test.describe("mobile workspace smoke", () => {
  test("every Settings section fits a phone and shows its active tab", async ({ page }) => {
    await signIn(page);
    for (const section of ["account", "appearance", "alerts", "people", "integrations", "agents", "backup"]) {
      await page.goto(`/?settings=${section}`);
      const active = page.getByRole("navigation", { name: "Settings sections" }).locator('[aria-current="page"]');
      await expect(active).toHaveText(new RegExp(section, "i"));
      await expect(active, section).toBeInViewport({ ratio: 1 });
      await expect(page.locator("main.workspace h2").first()).toBeVisible();
      await expectNoSidewaysOverflow(page, section);
    }

    await page.goto("/?settings=appearance");
    const choices = page.getByRole("button", { name: /columns|table view|density|Extra readable/ });
    await expect(choices).toHaveCount(4);
    const lefts = await choices.evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().left)));
    expect(new Set(lefts).size, "choices stack in one column").toBe(1);
  });

  test("Agents settings size the picker, tabs, checkboxes, and webhook label for a phone", async ({ page }) => {
    await signIn(page);
    for (const tab of ["identity", "access", "deliveries", "routing", "danger"]) {
      await page.goto(`/?settings=agents&agent=${builderAgent}&agentTab=${tab}`);
      const active = page.getByRole("tab", { selected: true });
      await expect(active).toHaveText(new RegExp(tab, "i"));
      await expect(active, tab).toBeInViewport({ ratio: 1 });
      await expectNoSidewaysOverflow(page, `agents ${tab}`);
    }

    const picker = page.getByRole("listbox", { name: "Agents" }).getByRole("option", { selected: true });
    const pickerBox = (await picker.boundingBox())!;
    expect(pickerBox.height).toBeGreaterThanOrEqual(44);
    expect(pickerBox.height).toBeLessThanOrEqual(72);

    await page.goto(`/?settings=agents&agent=${builderAgent}&agentTab=routing`);
    const types = page.getByRole("group", { name: "Supported task types" }).locator("label");
    await expect(types).toHaveCount(7);
    for (const type of await types.all()) {
      const chip = (await type.boundingBox())!;
      const checkbox = (await type.getByRole("checkbox").boundingBox())!;
      expect(chip.height).toBeGreaterThanOrEqual(40);
      expect([checkbox.width, checkbox.height]).toEqual([18, 18]);
      // Inline: the checkbox is vertically centred in its chip, beside the text.
      expect(Math.abs(checkbox.y + checkbox.height / 2 - (chip.y + chip.height / 2))).toBeLessThanOrEqual(1);
    }
    const provider = (await page.getByLabel("Provider", { exact: true }).boundingBox())!;
    const model = (await page.getByLabel("Model", { exact: true }).boundingBox())!;
    expect(model.y - (provider.y + provider.height)).toBeGreaterThanOrEqual(16);

    await page.goto(`/?settings=agents&agent=${builderAgent}&agentTab=access`);
    const label = page.locator("label", { hasText: "Dispatch webhook URL" });
    const icon = (await label.locator("svg").boundingBox())!;
    const text = (await label.locator("span").boundingBox())!;
    expect(icon.x + icon.width).toBeLessThanOrEqual(text.x);
    expect(Math.abs(icon.y + icon.height / 2 - (text.y + text.height / 2))).toBeLessThanOrEqual(2);
  });

  test("token controls, their confirmations, and the message toast suit a phone", async ({ page }) => {
    await signIn(page);
    await call(page, "POST", `/api/users/${builderAgent}/tokens`, { name: "Phone token", expiresInDays: 30 });
    await page.goto(`/?settings=agents&agent=${builderAgent}&agentTab=access`);
    for (const [action, title] of [["Reveal", /reveal/i], ["Revoke", /revoke/i]] as const) {
      const button = page.getByRole("button", { name: `${action} Phone token` }).first();
      const box = (await button.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      await button.click();
      const dialog = page.getByRole("dialog", { name: title });
      await expectDialogFits(page, dialog);
      await dialog.getByRole("button", { name: "Cancel" }).click();
    }

    await page.goto(`/?settings=agents&agent=${builderAgent}&agentTab=routing`);
    await page.getByRole("button", { name: "Save capabilities" }).click();
    const toast = page.getByRole("status").filter({ hasText: /saved|updated/i });
    const box = (await toast.boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - phone.width / 2)).toBeLessThanOrEqual(1);
    expect(box.y + box.height).toBeLessThanOrEqual(phone.height - 16);
  });

  test("project dialogs fit, keep roles visible, and leave the keyboard closed", async ({ page }) => {
    await signIn(page);
    await page.goto("/?project=TF&view=board");

    await page.getByRole("button", { name: "View project members" }).click();
    const members = page.getByRole("dialog", { name: "Members & agents" });
    await expect(members.locator("article").first()).toBeVisible();
    for (const member of await members.locator("article").all()) await expect(member.locator("em")).toBeVisible();
    const remove = (await members.getByRole("button", { name: "Remove Maya Chen" }).boundingBox())!;
    expect(Math.min(remove.width, remove.height)).toBeGreaterThanOrEqual(44);
    await expectDialogFits(page, members);
    await page.keyboard.press("Escape");
    if (await members.isVisible()) await members.locator("footer button").first().click();

    await openProjectAction(page, "Edit");
    const edit = page.getByRole("dialog");
    await expect(edit.getByLabel("Project name")).not.toBeFocused();
    await expectTouchHeight(edit.locator(".project-status-options label"), 40);
    await expectDialogFits(page, edit);
    await edit.getByRole("button", { name: "Archive project" }).click();
    const archive = page.getByRole("dialog", { name: /Archive TaskForge/ });
    await expectDialogFits(page, archive);
    await archive.getByRole("button", { name: "Cancel" }).click();

    await openProjectAction(page, "Delete");
    const deletion = page.getByRole("dialog", { name: "Delete TaskForge?" });
    await expect(deletion).toHaveAttribute("aria-modal", "true");
    await expect(deletion.getByRole("textbox")).not.toBeFocused();
    const prompt = deletion.locator("label > span");
    await expect(prompt).toHaveText("Type TF to confirm");
    expect((await prompt.boundingBox())!.height).toBeLessThan(24);
    await expectDialogFits(page, deletion);
    await deletion.getByRole("button", { name: "Cancel" }).click();

    await page.goto("/?project=TF&view=phases");
    await page.getByRole("button", { name: "Delete Phase 1" }).click();
    const phase = page.getByRole("dialog", { name: "Delete Phase 1?" });
    await expectDialogFits(page, phase);
    await phase.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await page.getByRole("complementary", { name: "Mobile navigation" }).getByRole("button", { name: "Log out" }).click();
    await expectDialogFits(page, page.getByRole("dialog", { name: /log out/i }));
  });

  test("phase merge, AI handoff, and attachment preview fit a phone", async ({ page }) => {
    await signIn(page);
    const key = `M${Date.now().toString(36).slice(-5)}`.toUpperCase();
    const { project } = await call<{ project: { id: string } }>(page, "POST", "/api/projects", { key, name: `Merge ${key}`, description: "", repoUrl: "https://github.com/example/merge", localRepoPath: null, color: "#6554C0" });
    try {
      await call(page, "PATCH", `/api/projects/${project.id}`, { mergeTarget: "phase" });
      const { phases } = await call<{ phases: unknown[] }>(page, "GET", `/api/projects/${project.id}/phases`);
      if (!phases.length) await call(page, "POST", `/api/projects/${project.id}/phases`, { number: 1, goal: "Merge from a phone.", isActive: true });
      await page.goto(`/?project=${key}&view=board`);
      await page.getByRole("button", { name: "Merge phase to main" }).click();
      await expectDialogFits(page, page.getByRole("dialog", { name: "Prepare phase merge" }));
    } finally {
      await call(page, "DELETE", `/api/projects/${project.id}`);
    }

    const { attachment } = await call<{ attachment: { id: string } }>(page, "POST", `/api/tasks/${seededTask}/attachments`, { fileName: "phone-notes.txt", mimeType: "text/plain", data: Buffer.from("A line of notes.\n".repeat(200)).toString("base64") });
    try {
      await page.goto("/?project=TF&task=TF-2");
      await page.getByRole("button", { name: "Send to AI" }).click();
      const handoff = page.getByRole("dialog", { name: /AI/ }).last();
      await expectDialogFits(page, handoff);
      // Large text must not push a footer label into its button's edges.
      await page.locator("html").evaluate((html) => html.setAttribute("data-text-size", "large"));
      for (const button of await handoff.locator("footer button").all()) {
        expect(await button.evaluate((element) => {
          const label = document.createRange();
          label.selectNodeContents(element);
          const [outer, inner] = [element.getBoundingClientRect(), label.getBoundingClientRect()];
          return Math.min(inner.left - outer.left, outer.right - inner.right);
        }), await button.innerText()).toBeGreaterThanOrEqual(8);
      }
      await expectDialogFits(page, handoff);
      await page.locator("html").evaluate((html) => html.setAttribute("data-text-size", "comfortable"));
      await handoff.getByRole("button", { name: "Cancel" }).click();

      await page.getByRole("button", { name: "Preview phone-notes.txt" }).click();
      const preview = page.getByRole("dialog", { name: "Preview of phone-notes.txt" });
      await expect(preview.getByText("A line of notes.").first()).toBeVisible();
      for (const size of [shortPhone, phone]) {
        await page.setViewportSize(size);
        const box = (await preview.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(size.height);
        await expectTouchHeight(preview.locator("header button"));
      }
    } finally {
      await call(page, "DELETE", `/api/attachments/${attachment.id}`);
    }
  });

  test("notifications dim the page and search rows use their full width", async ({ page }) => {
    await signIn(page);
    await page.locator(".mobile-topbar").getByRole("button", { name: /^Notifications/ }).click();
    const alpha = await page.locator(".notification-scrim").evaluate((scrim) => Number(/rgba\(.*, ([\d.]+)\)/.exec(getComputedStyle(scrim).backgroundColor)?.[1]));
    expect(alpha).toBeGreaterThanOrEqual(0.4);
    const panel = page.getByRole("complementary", { name: "Notifications" });
    for (const size of [shortPhone, phone]) {
      await page.setViewportSize(size);
      const box = (await panel.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    }
    await panel.getByRole("button", { name: "Close notifications" }).click();

    await page.locator(".mobile-topbar").getByRole("button", { name: "Search" }).click();
    await page.getByPlaceholder("Search tasks across every project…").fill("dashboard");
    const row = page.locator(".search-result").first();
    await expect(row).toBeVisible();
    await expect(row.locator(".search-result-arrow")).toBeHidden();
    const rowBox = (await row.boundingBox())!;
    const last = (await row.locator(":scope > :not(.search-result-arrow)").last().boundingBox())!;
    expect(rowBox.x + rowBox.width - (last.x + last.width)).toBeLessThanOrEqual(13);
    const palette = (await page.locator(".search-palette").boundingBox())!;
    expect(palette.y + palette.height).toBeLessThanOrEqual(phone.height);
  });
});
