import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PlansPanel } from "../src/components/TaskModal/parts/PlansPanel/PlansPanel";

test("written plans offer approval without promising new tasks", () => {
  const html = renderToStaticMarkup(createElement(PlansPanel, {
    project: {} as never, tasksById: new Map(), canControlRuns: true, reviewingPlan: null, onReviewPlan() {},
    plans: [{ id: "p", version: 1, sourceRunId: "run", summary: "Inspect tests", risks: [], acceptanceEvidence: [], items: [], status: "PROPOSED" } as never],
  }));
  assert.match(html, /Inspect tests/);
  assert.match(html, />Approve<\/button>/);
  assert.doesNotMatch(html, /create tasks/);
});

test("App imports TaskModal from components/TaskModal", () => {
  const app = readFileSync(resolve("src/App.tsx"), "utf8");
  assert.match(app, /from ["']\.\/components\/TaskModal["']/);
  assert.doesNotMatch(app, /from ["']\.\/components\/TaskModal\.tsx["']/);
});

test("TaskModal unit exposes the required co-located files", () => {
  const root = resolve("src/components/TaskModal");
  for (const file of ["index.ts", "TaskModal.tsx", "TaskModal.module.css", "types.ts"]) {
    assert.equal(readFileSync(resolve(root, file), "utf8").length > 0, true, file);
  }
});

test("task helper components are folder units", () => {
  for (const name of ["TaskTags", "TaskDependencies", "TaskTypePill"]) {
    const index = readFileSync(resolve(`src/components/${name}/index.ts`), "utf8");
    assert.match(index, new RegExp(`export \\{`));
    assert.equal(readFileSync(resolve(`src/components/${name}/${name}.module.css`), "utf8").length > 0, true);
  }
});

test("SendToAI is a folder unit", () => {
  const index = readFileSync(resolve("src/components/SendToAI/index.ts"), "utf8");
  assert.match(index, /export \{ SendToAI \}/);
  assert.equal(readFileSync(resolve("src/components/SendToAI/SendToAI.module.css"), "utf8").length > 0, true);
});

test("TaskModal includes tab panel parts tree", () => {
  const required = [
    "parts/DetailsPanel/DetailsPanel.tsx",
    "parts/UpdatesPanel/UpdatesPanel.tsx",
    "parts/PlansPanel/PlansPanel.tsx",
    "parts/AgentsPanel/AgentsPanel.tsx",
  ];
  for (const rel of required) {
    assert.equal(readFileSync(resolve("src/components/TaskModal", rel), "utf8").length > 0, true, rel);
  }
});

test("legacy TaskModal selectors were removed from global styles", () => {
  const css = readFileSync(resolve("src/styles/global.css"), "utf8");
  for (const selector of [".task-modal-tabs", ".send-to-ai-dialog", ".task-tag-editor", ".attachment-dropzone", ".task-agents-empty"]) {
    assert.equal(css.includes(selector), false, selector);
  }
});
