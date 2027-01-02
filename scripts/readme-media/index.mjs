// Re-creates every image and video in docs/images: npm run media:readme [-- demo | -- shots]
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, devices } from "@playwright/test";
import { createFactory, sha, startApp, wait } from "./factory.mjs";
import { Recorder } from "./recorder.mjs";

const size = { width: 1360, height: 800 };
const images = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../docs/images");
const only = process.argv[2];
if (only && !["demo", "shots"].includes(only)) throw new Error("Use demo, shots, or nothing for both");
if (only !== "shots" && spawnSync("ffmpeg", ["-version"]).status !== 0) throw new Error("Install ffmpeg to record the demo video");

const scratch = await mkdtemp(path.join(tmpdir(), "taskforge-media-files-"));
const output = path.join(scratch, "output");
await mkdir(output);
let app;
let browser;
const cleanUp = async () => {
  await browser?.close().catch(() => undefined);
  await app?.stop();
  await rm(scratch, { recursive: true, force: true });
};
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void cleanUp().finally(() => process.exit(1)); });

async function openPage(f, options) {
  const context = await browser.newContext({ locale: "en-US", ...options });
  await context.addInitScript((token) => localStorage.setItem("taskforge_token", token), f.owner);
  return context.newPage();
}
/** The app refreshes on its own timer; coming back to the tab refreshes it now. */
const refresh = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const taskUrl = (project, task) => `${app.webUrl}/?view=board&project=${project.key}&task=${project.key}-${task.number}`;
const boardUrl = (project) => `${app.webUrl}/?view=board&project=${project.key}`;

/** The product the scripted agents work on: a small report page, before and after its dark mode. */
async function drawCaptures() {
  const page = await browser.newPage({ viewport: { width: 900, height: 540 } });
  const shoot = async (stage, name, dark) => {
    const [back, card, text, muted] = dark ? ["#0b1020", "#171f36", "#f8fafc", "#94a3b8"] : ["#ffffff", "#f4f6fb", "#172b4d", "#64748b"];
    await page.setContent(`<style>body{margin:0;background:${back};color:${text};font:16px Inter,-apple-system,"Segoe UI",sans-serif}header{display:flex;justify-content:space-between;align-items:center;padding:22px 36px;font-weight:700}nav{display:flex;gap:22px;align-items:center;font-weight:500;color:${muted};font-size:14px}s{width:38px;height:20px;border-radius:10px;background:#6554c0;display:${dark ? "block" : "none"}}s:after{content:"";display:block;width:16px;height:16px;margin:2px 2px 2px 20px;border-radius:50%;background:#fff}main{padding:12px 36px}section{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}section div{background:${card};border-radius:12px;padding:18px;color:${muted};font-size:14px}section b{display:block;color:${text};font-size:26px;margin-top:6px}figure{margin:18px 0;height:210px;border-radius:12px;background:${card};display:flex;align-items:flex-end;gap:14px;padding:20px;box-sizing:border-box}figure i{flex:1;border-radius:6px 6px 0 0;background:linear-gradient(#8777d9,#6554c0)}</style><header>● Lumen<nav>Home<span>Reports</span><span>Team</span><s></s></nav></header><main><h2>Weekly report</h2><section><div>Visitors<b>12,480</b></div><div>Signups<b>1,204</b></div><div>Revenue<b>$8,910</b></div></section><figure>${[45, 62, 51, 78, 70, 88, 96].map((value) => `<i style="height:${value}%"></i>`).join("")}</figure></main>`);
    return { stage, name, data: (await page.screenshot()).toString("base64") };
  };
  const result = [await shoot("BEFORE", "Light only", false), await shoot("AFTER", "Dark mode on", true)];
  await page.close();
  return result;
}

const PLAN = {
  summary: "Ship the weekly report in three small pieces. The chart and the theme can be built at the same time.",
  risks: ["Dark mode needs enough contrast on the chart"],
  acceptanceEvidence: ["Before and after captures"],
  items: [
    { key: "theme", title: "Add a dark mode toggle", definitionOfDone: "The toggle is in the header and the choice is remembered.", priority: "HIGH", type: "FEATURE", estimatePoints: 3, expectedFiles: ["src/ThemeToggle.tsx"] },
    { key: "chart", title: "Draw the visitors chart", definitionOfDone: "Seven days are shown with an accessible label.", priority: "MEDIUM", type: "FEATURE", estimatePoints: 5, expectedFiles: ["src/VisitorsChart.tsx"] },
    { key: "export", title: "Export the report as CSV", definitionOfDone: "The file opens in a spreadsheet.", priority: "LOW", type: "FEATURE", estimatePoints: 2, dependencyKeys: ["chart"], expectedFiles: ["src/export.ts"] },
  ],
};
const USAGE = {
  build: { inputTokens: 48_200, outputTokens: 6_100, costMicros: 410_000, runtimeMs: 372_000 },
  review: { inputTokens: 21_400, outputTokens: 1_900, costMicros: 160_000, runtimeMs: 118_000 },
  fix: { inputTokens: 30_900, outputTokens: 3_200, costMicros: 690_000, runtimeMs: 204_000, model: "strong" },
};
const THEME = { branch: "agent/dark-mode", pullRequest: 12, title: "Add a dark mode toggle", files: ["src/ThemeToggle.tsx"] };
const FINDING = ["The toggle has no accessible label", "Screen readers announce only “button”."];
const FIXED = "Added an aria-label and a keyboard test. 44 passed, 0 failed";
const firstHead = sha("theme-1");
const fixedHead = sha("theme-2");

async function recordDemo(f, captures) {
  const { builder, reviewer, senior } = f.team;
  const lumen = await f.project({ key: "LUM", name: "Lumen", description: "A small analytics product for independent shops.", color: "#6554C0", phases: ["Launch the weekly report", "Share reports with the team"] });
  const me = (await f.asOwner("GET", "/auth/me")).user;
  const report = await f.task(lumen, "Build the weekly report", { assigneeId: me.id, priority: "HIGH", definitionOfDone: "A shop owner sees last week at a glance." });
  for (const title of ["Invite a teammate", "Email the report every Monday"]) await f.task(lumen, title, { phaseId: lumen.phases[1] });
  await f.propose(report.id, PLAN);
  await f.dispatch(); // First contact, so the project shows the service as running.

  const page = await openPage(f, { viewport: size });
  const recorder = new Recorder(page, size, scratch);
  await recorder.open();
  const dialog = page.getByRole("dialog");
  const open = async (url, ready) => { await page.goto(url); await ready.waitFor(); await wait(700); };
  const agentsTab = async (task) => { await open(taskUrl(lumen, task), dialog); await dialog.getByRole("tab", { name: /^Agents/ }).click(); await wait(600); };

  await open(taskUrl(lumen, report), dialog);
  await recorder.scene("Plan", "An agent breaks the work down. You approve the plan.", async () => {
    await recorder.click(dialog.getByRole("tab", { name: /^Plans/ }));
    await recorder.hold(1.8);
    await recorder.click(dialog.getByRole("button", { name: "Approve & create tasks" }));
    await dialog.getByText("3 executable tasks created").waitFor();
    await dialog.getByText("3 executable tasks created").scrollIntoViewIfNeeded();
    await recorder.hold(1.2);
  });
  await f.asOwner("PATCH", `/tasks/${report.id}`, { status: "DONE" });

  const badge = page.getByRole("button", { name: /^Managed by One Above All/ });
  await open(boardUrl(lumen), badge);
  const [theme, chart, exporter] = await Promise.all(PLAN.items.map((item) => f.find(lumen, item.title)));
  let themeRun;
  let chartRun;
  await recorder.scene("Dispatch", "One Above All hands out the phase. Nobody assigns anything.", async () => {
    await recorder.hold(1.2);
    await f.dispatch();
    await refresh(page);
    await recorder.hold(1.3);
    themeRun = await f.start(builder, theme.id, "IMPLEMENTATION");
    chartRun = await f.start(builder, chart.id, "IMPLEMENTATION");
    await refresh(page);
    await recorder.hold(1.8);
  });

  await f.log(themeRun, "Reading the task, definition of done, and repository conventions");
  await agentsTab(theme);
  await recorder.scene("Build", "Agents work in isolated worktrees. Progress streams into the task.", async () => {
    for (const line of ["Created branch agent/dark-mode in its own worktree", "Added ThemeToggle.tsx and wired it into the header", "Running tests: 42 passed, 0 failed"]) {
      await f.log(themeRun, line);
      await dialog.getByText(line).first().waitFor();
      await recorder.hold(0.9);
    }
    await recorder.hold(0.5);
  });

  await f.ask(chartRun, "Should the chart start the week on Sunday or Monday?");
  await open(`${app.webUrl}/?view=inbox`, page.getByRole("article").first());
  await recorder.scene("Answer", "Questions wait in one inbox. Your answer resumes the work.", async () => {
    const question = page.getByRole("article").filter({ hasText: "start the week" });
    await recorder.hold(0.9);
    await recorder.type(question.getByRole("textbox"), "Monday, like the rest of the app.");
    await recorder.click(question.getByRole("button", { name: "Answer & resume" }));
    await question.waitFor({ state: "detached" });
    await recorder.hold(1);
  });

  await f.publish(themeRun, { ...THEME, headSha: firstHead, captures: captures.map((capture) => ({ ...capture, name: `${capture.name} (first try)` })) });
  await f.finish(themeRun, USAGE.build);
  await f.dispatch();
  const review = await f.start(reviewer, theme.id, "REVIEW");
  await f.log(review, "Finding P2: the toggle has no accessible label");
  await agentsTab(theme);
  let finding;
  let fix;
  await recorder.scene("Review", "A second agent reviews. The fix goes to a stronger one.", async () => {
    await recorder.hold(1.5);
    finding = await f.requestFix(review, ...FINDING);
    await f.finish(review, USAGE.review);
    fix = await f.start(senior, theme.id, "FIX");
    await f.log(fix, FIXED);
    await dialog.getByText(FIXED).first().waitFor();
    const reason = dialog.getByText(/Escalated to Senior Agent/).first();
    await reason.waitFor();
    await reason.scrollIntoViewIfNeeded();
    const box = await reason.boundingBox();
    await recorder.move(box.x + 120, box.y + 8);
    await recorder.hold(2);
  });

  await f.publish(fix, { ...THEME, headSha: fixedHead, captures });
  await f.finish(fix, USAGE.fix);
  await agentsTab(theme);
  await recorder.scene("Prove", "UI work needs before and after captures of the exact commit.", async () => {
    const proof = page.getByRole("region", { name: "Visual proof" });
    await recorder.move(700, 420);
    await proof.evaluate((element) => element.scrollIntoView({ behavior: "smooth", block: "start" }));
    await wait(700);
    await recorder.hold(3);
  });

  const closeOut = async (task, run, head, pullRequest) => {
    await f.approve(run, head, pullRequest);
    await f.finish(run, USAGE.review);
  };
  await f.dispatch();
  const second = await f.start(reviewer, theme.id, "RE_REVIEW");
  await f.call(reviewer.token, "POST", `/findings/${finding.id}/disposition`, { disposition: "ACCEPTED", reason: "The label is announced.", headSha: fixedHead });
  await closeOut(theme, second, fixedHead, THEME.pullRequest);
  await open(taskUrl(lumen, theme), dialog);
  const gate = page.getByRole("region", { name: "Merge gate" });
  await gate.waitFor();
  await gate.scrollIntoViewIfNeeded();
  await wait(500);
  await recorder.scene("Merge", "Checks and review are in. You authorize, and the Merge Worker merges.", async () => {
    await recorder.hold(1.5);
    await recorder.click(gate.getByRole("button", { name: "Authorize merge" }));
    await gate.getByText(/Merge authorized/).waitFor();
    await recorder.hold(1);
    await f.mergeWorker(theme.id);
    await gate.getByText(/confirmed by GitHub/).waitFor({ timeout: 10_000 });
    await recorder.hold(1.6);
  });

  // The rest of the phase goes through the same steps off camera.
  await f.asOwner("PATCH", `/tasks/${theme.id}`, { status: "DONE" });
  for (const [task, pullRequest] of [[chart, 13], [exporter, 14]]) {
    await f.dispatch();
    await deliver(f, task, pullRequest);
  }
  await open(`${app.webUrl}/?view=inbox`, page.getByRole("article").first());
  await recorder.scene("Next phase", "The phase is done. Start the next one and the line keeps moving.", async () => {
    await recorder.hold(2);
    await recorder.click(page.getByRole("button", { name: /^Start phase 2/i }));
    await page.getByRole("button", { name: /^Start phase 2/i }).waitFor({ state: "detached" });
    await recorder.hold(0.6);
    await recorder.click(page.getByRole("button", { name: /^Lumen\./ }));
    await badge.waitFor();
    await recorder.hold(0.8);
    await f.dispatch();
    await refresh(page);
    await recorder.hold(1);
    for (const title of ["Invite a teammate", "Email the report every Monday"]) await f.start(builder, (await f.find(lumen, title)).id, "IMPLEMENTATION");
    await refresh(page);
    await recorder.hold(2.2);
  });
  console.log(`Demo length: ${(await recorder.save(output)).toFixed(1)} s`);
  await page.context().close();
}

/** Build, review, and merge one task that needs no fix. */
async function deliver(f, task, pullRequest) {
  const headSha = sha(`head-${pullRequest}-${task.id}`);
  const run = await f.start(f.team.builder, task.id, "IMPLEMENTATION");
  await f.publish(run, { headSha, branch: `agent/${pullRequest}`, pullRequest, title: task.title, files: ["src/report.ts"] });
  await f.finish(run, USAGE.build);
  await f.dispatch();
  const review = await f.start(f.team.reviewer, task.id, "REVIEW");
  await f.approve(review, headSha, pullRequest);
  await f.finish(review, USAGE.review);
  await f.asOwner("POST", `/tasks/${task.id}/gate/merge`, { headSha });
  await f.mergeWorker(task.id);
  await f.asOwner("PATCH", `/tasks/${task.id}`, { status: "DONE" });
}

async function takeShots(f, captures) {
  const { builder, reviewer, senior } = f.team;
  const lumen = await f.project({ key: "LUM", name: "Lumen", description: "A small analytics product for independent shops.", color: "#6554C0", phases: ["Launch the weekly report", "Share reports with the team"], tasksAtOnce: 5 });
  const page = await openPage(f, { viewport: size });
  const dialog = page.getByRole("dialog");
  const shoot = async (name) => { await wait(900); await page.screenshot({ path: path.join(output, `${name}.png`) }); };
  const open = async (url, ready) => { await page.goto(url); await ready.waitFor(); await wait(500); };

  // Finished work, so the board and dashboard have a history.
  for (const [title, type, estimatePoints, pullRequest] of [["Set up the report page", "FEATURE", 3, 8], ["Import last week's sales", "FEATURE", 5, 9], ["Fix rounding in totals", "BUG", 1, 10]]) {
    const task = await f.task(lumen, title, { type, estimatePoints, priority: "HIGH" });
    await f.dispatch();
    await deliver(f, task, pullRequest);
  }

  // One task goes through review, an escalated fix, proof, and approval.
  const theme = await f.task(lumen, "Add a dark mode toggle", { priority: "HIGH", estimatePoints: 3, definitionOfDone: "The toggle is in the header and the choice is remembered." });
  await f.dispatch();
  const build = await f.start(builder, theme.id, "IMPLEMENTATION");
  for (const line of ["Created branch agent/dark-mode in its own worktree", "Added ThemeToggle.tsx and wired it into the header", "Running tests: 42 passed, 0 failed"]) await f.log(build, line);
  await f.publish(build, { ...THEME, headSha: firstHead, captures });
  await f.finish(build, USAGE.build);
  await f.dispatch();
  const review = await f.start(reviewer, theme.id, "REVIEW");
  await f.log(review, "Finding P2: the toggle has no accessible label");
  const finding = await f.requestFix(review, ...FINDING);
  await f.finish(review, USAGE.review);
  const fix = await f.start(senior, theme.id, "FIX");
  await f.log(fix, FIXED);
  await open(taskUrl(lumen, theme), dialog);
  await dialog.getByRole("tab", { name: /^Agents/ }).click();
  await dialog.getByText(/Escalated to Senior Agent/).first().waitFor();
  await shoot("agents");
  await f.publish(fix, { ...THEME, headSha: fixedHead, captures });
  await f.finish(fix, USAGE.fix);
  await page.reload();
  await dialog.getByRole("tab", { name: /^Agents/ }).click();
  const proof = page.getByRole("region", { name: "Visual proof" });
  await proof.evaluate((element) => element.scrollIntoView({ block: "start" }));
  await shoot("visual-proof");
  await f.dispatch();
  const second = await f.start(reviewer, theme.id, "RE_REVIEW");
  await f.call(reviewer.token, "POST", `/findings/${finding.id}/disposition`, { disposition: "ACCEPTED", reason: "The label is announced.", headSha: fixedHead });
  await f.approve(second, fixedHead, THEME.pullRequest);
  await f.finish(second, USAGE.review);
  await open(taskUrl(lumen, theme), page.getByRole("region", { name: "Merge gate" }).getByRole("button", { name: "Authorize merge" }));
  await shoot("merge");

  // The rest of the phase is in motion.
  const chart = await f.task(lumen, "Draw the visitors chart", { estimatePoints: 5, priority: "HIGH" });
  const empty = await f.task(lumen, "Explain an empty report", { estimatePoints: 2, type: "UPDATE", priority: "LOW" });
  const speed = await f.task(lumen, "Load the report faster", { estimatePoints: 3, priority: "HIGH" });
  await f.dispatch();
  const running = [];
  for (const item of [chart, empty, speed]) running.push(await f.start(builder, item.id, "IMPLEMENTATION"));
  await f.publish(running[2], { headSha: sha("speed"), branch: "agent/speed", pullRequest: 15, title: speed.title, files: ["src/report.ts"] });
  await f.finish(running[2], USAGE.build);
  await f.dispatch();
  await f.start(reviewer, speed.id, "REVIEW");
  await f.task(lumen, "Export the report as CSV", { estimatePoints: 2, priority: "LOW", dependencyIds: [chart.id] });
  await f.task(lumen, "Document the report page", { estimatePoints: 1, type: "DOCS", priority: "LOW", dependencyIds: [chart.id] });

  const orbit = await f.project({ key: "ORB", name: "Orbit", description: "The courier app.", color: "#0B875B", phases: ["Track a delivery"] });
  const regions = await f.task(orbit, "Send delivery alerts");
  const migration = await f.task(orbit, "Move to the new maps service", { assigneeId: f.team.maya.id });
  await f.dispatch();
  await f.ask(await f.start(builder, regions.id, "IMPLEMENTATION"), "Should couriers get alerts by text message or push? Both are set up; push is free.");
  await f.propose(migration.id, { summary: "Switch in three steps, so either map can be used until the last one.", items: [{ key: "adapter", title: "Add the new maps adapter", priority: "HIGH", type: "FEATURE", estimatePoints: 3 }] });
  const harbor = await f.project({ key: "HAR", name: "Harbor", description: "The booking site.", color: "#C25100", phases: ["Take the first booking", "Accept group bookings"] });
  const booking = await f.task(harbor, "Confirm a booking by email");
  await f.task(harbor, "Book for a group", { phaseId: harbor.phases[1] });
  await f.dispatch();
  await deliver(f, booking, 21);
  await f.dispatch();

  await open(boardUrl(lumen), page.getByText("Running", { exact: true }).first());
  await shoot("board");
  await open(`${app.webUrl}/?view=inbox`, page.getByRole("article").first());
  await shoot("inbox");
  await open(boardUrl(lumen), page.getByRole("button", { name: "Dashboard", exact: true }));
  await page.getByRole("button", { name: "Dashboard", exact: true }).click();
  await page.getByRole("heading", { name: "Lumen dashboard" }).waitFor();
  await page.getByRole("region", { name: "Agent usage and budgets" }).evaluate((element) => element.scrollIntoView({ block: "start" }));
  await shoot("dashboard");

  const phone = await openPage(f, { ...devices["iPhone 13"], defaultBrowserType: undefined, viewport: { width: 375, height: 720 } });
  const screens = [];
  for (const url of [boardUrl(lumen), `${app.webUrl}/?view=inbox`, taskUrl(lumen, theme)]) {
    await phone.goto(url);
    await phone.waitForLoadState("networkidle");
    await wait(900);
    screens.push((await phone.screenshot()).toString("base64"));
  }
  await page.goto("about:blank");
  await page.setContent(`<style>body{margin:0;height:800px;display:flex;gap:56px;align-items:center;justify-content:center;background:linear-gradient(135deg,#1b2140,#6554c0)}img{width:360px;border:8px solid #0b1020;border-radius:36px;box-shadow:0 24px 60px #0006}</style>${screens.map((data) => `<img src="data:image/png;base64,${data}">`).join("")}`);
  await shoot("mobile");
}

try {
  app = await startApp();
  browser = await chromium.launch();
  const captures = await drawCaptures();
  if (only !== "shots") await recordDemo(await createFactory(app), captures);
  if (only !== "demo") {
    if (!only) { await app.stop(); app = await startApp(); }
    await takeShots(await createFactory(app), captures);
  }
  // Nothing in docs/images changes unless everything worked.
  for (const file of await readdir(output)) await copyFile(path.join(output, file), path.join(images, file));
  console.log(`Wrote ${(await readdir(output)).join(", ")}`);
} finally {
  await cleanUp();
}
